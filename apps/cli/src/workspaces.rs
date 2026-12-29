//! Which of its owner's workspaces this machine runs jobs in, for `connect` and `whoami`.

use crate::api::{self, Reply};
use crate::credentials::Credentials;
use serde::Deserialize;

#[derive(Deserialize, Clone, Debug)]
struct Choice {
    name: String,
}

#[derive(Deserialize, Clone, Debug)]
struct MachineWorkspaces {
    others: Vec<Choice>,
}

fn others(credentials: &Credentials) -> Option<Vec<Choice>> {
    match api::call_as_machine(credentials, "GET", "/api/machines/me/workspaces", None) {
        Reply::Ok(body) => serde_json::from_value::<MachineWorkspaces>(body)
            .ok()
            .map(|w| w.others),
        _ => None,
    }
}

/// "Acme", "Acme and atticoos", "Acme, Beta and atticoos".
pub fn join_names(names: Vec<&str>) -> String {
    match names.split_last() {
        None => String::new(),
        Some((last, [])) => (*last).to_string(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
    }
}

/// Why a machine has no workspaces, for `connect` and `whoami`: its owner has none yet (install
/// Kinhin Relay), or the machine just isn't in any of theirs (add one on the Runners page).
pub fn empty_notice(credentials: &Credentials) -> String {
    let name = &credentials.machine.name;
    if let Some(others) = others(credentials).filter(|o| !o.is_empty()) {
        return format!(
            "{name} isn't in any of your workspaces, so it takes no jobs. Add it to {} on the Runners page: {}/runners",
            join_names(others.iter().map(|w| w.name.as_str()).collect()),
            credentials.server.trim_end_matches('/')
        );
    }
    no_workspace_yet(name, &credentials.server)
}

/// Said after signing in when the machine isn't in any workspace yet.
pub fn no_workspace_yet(machine: &str, server: &str) -> String {
    format!(
        "{machine} isn't in a workspace yet. It takes jobs once Kinhin Relay is installed on a GitHub account or org you belong to, or once an org owner accepts your install request.\nInstall: {}/api/github/install",
        server.trim_end_matches('/')
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_names() {
        assert_eq!(join_names(vec!["A"]), "A");
        assert_eq!(join_names(vec!["A", "B", "C"]), "A, B and C");
    }
}
