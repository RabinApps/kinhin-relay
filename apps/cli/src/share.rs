//! Who can run jobs on this machine: `connect --share` and `login --share`. The CLI says only-me
//! and anyone; the gateway stores only_me and anyone.

use crate::api::{self, Reply};
use crate::credentials::Credentials;
use crate::error::Error;
use serde_json::json;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Share {
    OnlyMe,
    Anyone,
}

impl Share {
    pub fn parse(value: &str) -> Option<Share> {
        match value {
            "only-me" => Some(Share::OnlyMe),
            "anyone" => Some(Share::Anyone),
            _ => None,
        }
    }

    pub fn from_sharing(value: &str) -> Option<Share> {
        match value {
            "only_me" => Some(Share::OnlyMe),
            "anyone" => Some(Share::Anyone),
            _ => None,
        }
    }

    fn sharing(self) -> &'static str {
        match self {
            Share::OnlyMe => "only_me",
            Share::Anyone => "anyone",
        }
    }

    pub fn choice(self) -> &'static str {
        match self {
            Share::OnlyMe => "only-me",
            Share::Anyone => "anyone",
        }
    }

    /// What the dashboard calls a machine with this sharing.
    pub fn kind(self) -> &'static str {
        match self {
            Share::OnlyMe => "personal runner",
            Share::Anyone => "shared runner",
        }
    }

    /// Its choice, kind and meaning on one line, as `whoami` and `connect` show it.
    pub fn summary(self, scope: &str) -> String {
        format!(
            "{} ({}): {}",
            self.choice(),
            self.kind(),
            self.meaning(scope)
        )
    }

    /// What it means, as in "<machine> runs only jobs you started".
    pub fn meaning(self, scope: &str) -> String {
        match self {
            Share::OnlyMe => "runs only jobs you started".into(),
            Share::Anyone => format!("runs any job in {scope}, including teammates' and bots'"),
        }
    }
}

/// `--share` as given, or a USAGE error.
pub fn arg(value: Option<&str>) -> Result<Option<Share>, Error> {
    match value {
        None | Some("") => Ok(None),
        Some(value) => Share::parse(value).map(Some).ok_or_else(|| {
            Error::new(
                "USAGE",
                format!("--share takes only-me or anyone, not {value:?}."),
            )
        }),
    }
}

pub enum Outcome {
    Ok(Share),
    Revoked,
    Failed(String),
}

/// PUT /api/machines/me/sharing.
pub fn set(credentials: &Credentials, share: Share) -> Outcome {
    let server = &credentials.server;
    match api::call_as_machine(
        credentials,
        "PUT",
        "/api/machines/me/sharing",
        Some(&json!({ "sharing": share.sharing() })),
    ) {
        Reply::Ok(body) => match body["machine"]["sharing"]
            .as_str()
            .and_then(Share::from_sharing)
        {
            Some(now) => Outcome::Ok(now),
            None => Outcome::Failed(format!("{server} sent an unexpected response")),
        },
        Reply::Revoked => Outcome::Revoked,
        Reply::Status(404 | 405, _) => {
            Outcome::Failed(format!("{server} doesn't support sharing yet"))
        }
        Reply::Status(status, body) => Outcome::Failed(api::failure_reason(server, status, &body)),
        Reply::Unreachable(reason) => Outcome::Failed(reason),
    }
}

pub fn revoked(name: &str) -> Error {
    Error::new(
        "REVOKED",
        format!(
            "{name} was removed or its token is no longer valid.\nRun `kinhin-relay connect` to sign in again."
        ),
    )
}
