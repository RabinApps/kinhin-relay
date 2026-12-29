//! The one-job runner a `run_forge` message hands the machine: checks it, and gets the forge's own
//! runner ready to take that one job. The relay has registered it already, so the message holds
//! only that runner's credentials.

use crate::error::Error;
use crate::forge_install;
use serde::Deserialize;
use serde_json::json;
use std::fmt;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long a runner waits for its job. The job is already queued when the message comes, so one
/// that takes longer was cancelled, and the slot goes back.
pub const JOB_WAIT: Duration = Duration::from_secs(5 * 60);

/// The shortest piece of a token worth hiding: gitlab-runner logs the first nine characters.
const TOKEN_PIECE: usize = 8;

#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Forge {
    Gitea,
    Forgejo,
    Gitlab,
}

#[derive(Deserialize, Clone, PartialEq)]
pub struct ForgeRunner {
    pub forge: Forge,
    pub server: String,
    pub id: String,
    pub uuid: Option<String>,
    pub token: String,
    pub name: String,
    pub label: String,
}

/// Without the token, so no log or error can hold it.
impl fmt::Debug for ForgeRunner {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.debug_struct("ForgeRunner")
            .field("forge", &self.forge)
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// A program and its arguments, and the file that holds the runner's token until it has a job.
pub struct Start {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub secret_file: PathBuf,
}

/// The capabilities `connect` announces: the forges whose jobs this machine can run. `platform`
/// has let only Linux on x64 and arm64 this far, which both runners have a build for.
/// gitlab-runner's shell executor also needs git and bash. Forgejo's isn't here: nobody has
/// checked its one-job mode from this CLI.
pub fn capabilities(path: &std::ffi::OsStr) -> Vec<&'static str> {
    let has = |name| forge_install::on_path(name, path).is_some();
    let mut forges = vec!["forge:gitea"];
    if has("git") && has("bash") {
        forges.push("forge:gitlab");
    }
    forges
}

/// Why the runner is refused, never quoting the token or an address that may hold a password.
pub fn check(runner: &ForgeRunner, route_id: &str) -> Result<(), String> {
    check_server(&runner.server)?;
    let texts = [&runner.token, &runner.name, &runner.label];
    if texts
        .iter()
        .any(|t| t.is_empty() || t.chars().any(char::is_control))
    {
        return Err("its token, name or label is empty or has control characters".into());
    }
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    if !runner.label.ends_with(&format!("-{route_id}")) || !runner.label.chars().all(plain) {
        return Err(format!("its label isn't for job {route_id}"));
    }
    match runner.forge {
        Forge::Gitea if runner.id.parse::<i64>().is_err() || runner.uuid.is_none() => {
            Err("it has no id or uuid for Gitea".into())
        }
        Forge::Forgejo => Err("this version doesn't run Forgejo jobs".into()),
        _ => Ok(()),
    }
}

/// https, or http to an address on this machine or a private network, where a self-hosted forge
/// may have no certificate. Anywhere else, http would show the token to the network.
fn check_server(server: &str) -> Result<(), String> {
    let url = url::Url::parse(server).map_err(|_| "its server isn't an address".to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("its server's address holds a user name or password".into());
    }
    if url.query().is_some() || url.fragment().is_some() || server.chars().any(char::is_control) {
        return Err("its server isn't a plain address".into());
    }
    let private = match url.host() {
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            !name.contains('.')
                || [".localhost", ".local", ".internal", ".home.arpa", ".lan"]
                    .iter()
                    .any(|suffix| name.ends_with(suffix))
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        None => return Err("its server isn't an address".into()),
    };
    match url.scheme() {
        "https" => Ok(()),
        "http" if private => Ok(()),
        _ => Err(format!(
            "its server {} isn't https",
            url.origin().ascii_serialization()
        )),
    }
}

/// Empties a slot's folder for the next job, keeping its lock and the copy of Node.js that Gitea's
/// runner downloads for JavaScript actions.
pub fn clean(dir: &Path) {
    let work = dir.join("work");
    for (parent, keep) in [(&work, "node"), (&dir.to_path_buf(), "job.lock")] {
        for entry in std::fs::read_dir(parent).into_iter().flatten().flatten() {
            let path = entry.path();
            if entry.file_name() == keep || path == work {
                continue;
            }
            let _ = std::fs::remove_dir_all(&path).or_else(|_| std::fs::remove_file(&path));
        }
    }
}

/// Creates a folder only this user can read.
pub fn private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}

/// Downloads the runner if this machine doesn't have it, and writes its settings in `dir`. The
/// token goes in a file only this user can read, since arguments show in `ps` and jobs inherit
/// the runner's environment.
pub fn prepare(runner: &ForgeRunner, dir: &Path, downloads: &Path) -> Result<Start, Error> {
    let program = forge_install::ensure(runner.forge, downloads)?;
    write_settings(runner, dir, program)
        .map_err(|e| Error::new("RUNNER_SETUP", format!("Couldn't set up the runner: {e}")))
}

fn write_settings(runner: &ForgeRunner, dir: &Path, program: PathBuf) -> std::io::Result<Start> {
    let work = dir.join("work");
    private_dir(&work)?;
    if runner.forge == Forge::Gitlab {
        let config = dir.join("config.toml");
        write_private(&config, &gitlab_config(runner, &work))?;
        let args = [
            "--log-format",
            "text",
            "run-single",
            "--config",
            &config.to_string_lossy(),
            "--runner",
            &runner.name,
            "--max-builds",
            "1",
            "--wait-timeout",
            &JOB_WAIT.as_secs().to_string(),
        ];
        return Ok(Start {
            program,
            args: args.map(String::from).into(),
            secret_file: config,
        });
    }
    let registration = dir.join(".runner");
    write_private(&registration, &gitea_registration(runner))?;
    let config = dir.join("config.yaml");
    // JSON is YAML. The cache server is off because each one needs a store of its own to itself.
    let settings = json!({
        "runner": { "file": registration, "capacity": 1 },
        "cache": { "enabled": false },
        "host": { "workdir_parent": work },
    });
    write_private(&config, &settings.to_string())?;
    let args = ["--config", &config.to_string_lossy(), "daemon", "--once"];
    Ok(Start {
        program,
        args: args.map(String::from).into(),
        secret_file: registration,
    })
}

/// The `.runner` file `gitea-runner register --ephemeral` would have written. `:host` runs steps on
/// this machine, as GitHub's runner does.
fn gitea_registration(runner: &ForgeRunner) -> String {
    json!({
        "id": runner.id.parse::<i64>().unwrap_or_default(),
        "uuid": runner.uuid,
        "name": runner.name,
        "token": runner.token,
        "address": runner.server,
        "labels": [format!("{}:host", runner.label)],
        "ephemeral": true,
    })
    .to_string()
}

fn gitlab_config(runner: &ForgeRunner, work: &Path) -> String {
    // A JSON string without control characters is a TOML string too, but for DEL, which `check`
    // refuses.
    let quote = |text: &str| json!(text).to_string();
    let folder = |name: &str| quote(&work.join(name).to_string_lossy());
    format!(
        "concurrent = 1\ncheck_interval = 3\n\n[[runners]]\nname = {}\nurl = {}\ntoken = {}\nexecutor = \"shell\"\nshell = \"bash\"\nbuilds_dir = {}\ncache_dir = {}\n",
        quote(&runner.name),
        quote(&runner.server),
        quote(&runner.token),
        folder("builds"),
        folder("cache"),
    )
}

fn write_private(file: &Path, contents: &str) -> std::io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(file)?
        .write_all(contents.as_bytes())
}

/// Whether the runner's log line says it has its job.
pub fn took_job(line: &str) -> bool {
    // gitea-runner 6 writes `msg="task started"`, older ones `msg="task 12 repo is …"`.
    line.contains("msg=\"task ") || line.contains("Checking for jobs... received")
}

/// The job's name and result from gitlab-runner's line for how it ended, in the words GitHub's
/// runner uses. gitea-runner doesn't log a result.
pub fn job_result(line: &str) -> Option<(String, &'static str)> {
    let result = if line.contains("msg=\"Job succeeded\"") {
        "Succeeded"
    } else if line.contains("msg=\"Job failed") {
        "Failed"
    } else {
        return None;
    };
    let rest = line.split_once(" job_name=")?.1;
    let name = match rest.strip_prefix('"') {
        Some(quoted) => quoted.split('"').next(),
        None => rest.split(' ').next(),
    };
    Some((name?.to_string(), result))
}

/// The text without the token, or any piece of it long enough to matter.
pub fn redact(text: &str, token: &str) -> String {
    let token: Vec<char> = token.chars().collect();
    let size = TOKEN_PIECE.min(token.len());
    let text: Vec<char> = text.chars().collect();
    let mut hidden = vec![false; text.len()];
    if size > 0 {
        for (at, piece) in text.windows(size).enumerate() {
            if token.windows(size).any(|t| t == piece) {
                hidden[at..at + size].fill(true);
            }
        }
    }
    let mut out = String::new();
    for (at, c) in text.iter().enumerate() {
        if !hidden[at] {
            out.push(*c);
        } else if at == 0 || !hidden[at - 1] {
            out.push_str("***");
        }
    }
    out
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    pub fn runner(forge: Forge) -> ForgeRunner {
        ForgeRunner {
            forge,
            server: "https://git.example.com".into(),
            id: "7".into(),
            uuid: Some("u-1".into()),
            token: "glrt-abcdefghijklmnop".into(),
            name: "relay \"r1\"".into(),
            label: "rr-r1".into(),
        }
    }

    pub fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rr-forge-{}", fastrand::u64(..)));
        private_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn takes_https_and_http_only_on_a_private_network() {
        for server in [
            "https://git.example.com",
            "https://git.example.com:8443/gitea",
            "http://127.0.0.1:3000",
            "http://[::1]:3000",
            "http://192.168.1.4",
            "http://gitea:3000",
            "http://git.lan",
        ] {
            assert_eq!(check_server(server), Ok(()), "{server}");
        }
        for server in [
            "http://git.example.com",
            "http://8.8.8.8",
            "http://169.254.169.254",
            "ftp://git.lan",
            "https://ada:hunter2@git.example.com",
            "https://git.example.com/?token=hunter2",
            "git.example.com",
        ] {
            let reason = check_server(server).unwrap_err();
            assert!(!reason.contains("hunter2"), "{reason}");
        }
    }

    #[test]
    fn refuses_other_routes_and_forges_it_cant_run() {
        assert_eq!(check(&runner(Forge::Gitea), "r1"), Ok(()));
        assert_eq!(check(&runner(Forge::Gitlab), "r1"), Ok(()));
        assert!(check(&runner(Forge::Gitea), "r2").is_err());
        assert!(check(&runner(Forge::Forgejo), "r1").is_err());
        let mut no_uuid = runner(Forge::Gitea);
        no_uuid.uuid = None;
        assert!(check(&no_uuid, "r1").is_err());
        let mut schema = runner(Forge::Gitea);
        schema.label = "x:docker://evil,rr-r1".into();
        assert!(check(&schema, "r1").is_err());
        let mut lines = runner(Forge::Gitlab);
        lines.name = "a\nb".into();
        assert!(check(&lines, "r1").is_err());
    }

    #[test]
    fn announces_gitlab_only_with_git_and_bash() {
        let dir = temp();
        assert_eq!(capabilities(dir.as_os_str()), ["forge:gitea"]);
        for name in ["git", "bash"] {
            let file = dir.join(name);
            std::fs::write(&file, "").unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(
            capabilities(dir.as_os_str()),
            ["forge:gitea", "forge:gitlab"]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn writes_the_token_only_to_a_private_file() {
        for forge in [Forge::Gitea, Forge::Gitlab] {
            let (dir, runner) = (temp(), runner(forge));
            let start = write_settings(&runner, &dir, "runner".into()).unwrap();
            assert!(!start.args.iter().any(|a| a.contains(&runner.token)));
            let held = std::fs::read_to_string(&start.secret_file).unwrap();
            assert!(held.contains(&runner.token));
            let mode = std::fs::metadata(&start.secret_file).unwrap().permissions();
            assert_eq!(mode.mode() & 0o777, 0o600);
            std::fs::create_dir_all(dir.join("work/node")).unwrap();
            std::fs::create_dir_all(dir.join("work/builds/x")).unwrap();
            clean(&dir);
            assert!(!start.secret_file.exists() && !dir.join("work/builds").exists());
            assert!(dir.join("work/node").exists());
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[test]
    fn registers_gitea_as_a_one_job_host_runner() {
        let written: serde_json::Value =
            serde_json::from_str(&gitea_registration(&runner(Forge::Gitea))).unwrap();
        assert_eq!(written["id"], 7);
        assert_eq!(written["ephemeral"], true);
        assert_eq!(written["labels"], json!(["rr-r1:host"]));
        assert_eq!(written["address"], "https://git.example.com");
    }

    #[test]
    fn hides_the_token_and_the_piece_gitlab_runner_logs() {
        let token = "glrt-abcdefghijklmnop";
        assert_eq!(redact(&format!("a {token} b"), token), "a *** b");
        assert_eq!(
            redact("with token abcdefghi ... é", token),
            "with token *** ... é"
        );
        assert_eq!(redact("nothing here", token), "nothing here");
        assert_eq!(redact("anything", ""), "anything");
    }

    #[test]
    fn reads_the_runners_lines() {
        assert!(took_job(
            r#"time="x" level=info msg="task started" job=good task_id=3"#
        ));
        assert!(took_job(
            r#"level=info msg="task 12 repo is a/b https://github.com""#
        ));
        assert!(took_job(
            r#"level=info msg="Checking for jobs... received" job=7"#
        ));
        assert!(!took_job(r#"level=info msg="Starting runner daemon""#));
        assert_eq!(
            job_result(r#"level=info msg="Job succeeded" job=7 job_name="unit tests" project=1"#),
            Some(("unit tests".into(), "Succeeded"))
        );
        assert_eq!(
            job_result(
                r#"level=warning msg="Job failed: exit status 3" job=7 job_name=test project=1"#
            ),
            Some(("test".into(), "Failed"))
        );
        assert_eq!(job_result(r#"msg="Updating job..." job_name=test"#), None);
    }
}
