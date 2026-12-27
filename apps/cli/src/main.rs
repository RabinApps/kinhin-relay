//! `kinhin-relay` in Rust, for Linux machines: `connect` (with sign-in and runner install and
//! updates), `init`, `login`, `whoami`, `pause` and `resume`. On a Mac, Kinhin takes jobs instead.

mod api;
mod connect;
mod connection;
mod credentials;
mod device;
mod error;
mod events;
mod forge_install;
mod forge_runner;
mod history;
mod init;
mod install;
mod jit_config;
mod job;
mod live;
mod login;
mod pause;
mod protocol;
mod share;
mod sys;
mod ui;
mod usage;
mod whoami;
mod workspaces;

use std::sync::LazyLock;

pub const VERSION: &str = env!("KINHIN_RELAY_VERSION");
pub static USER_AGENT: LazyLock<String> = LazyLock::new(|| format!("kinhin-relay-cli/{VERSION}"));

const SERVER_HELP: &str =
    "Kinhin Relay URL (default: $KINHIN_RELAY_URL or https://relay.kinhin.dev)";
const SHARE_HELP: &str = "Who can run jobs on this machine: only-me (jobs you started) or anyone in your workspaces. Skips the question.";

/// A command's name, what it does, its usage line, and its options with what each does.
type Command = (
    &'static str,
    &'static str,
    &'static str,
    &'static [(&'static str, &'static str)],
);

const COMMANDS: &[Command] = &[
    (
        "connect",
        "Put this machine online for your workspaces, as a personal runner unless you share it, and run the jobs the gateway sends it. Signs in on first run; Ctrl-C takes the machine offline.",
        "kinhin-relay connect [options]",
        &[
            ("--server URL", SERVER_HELP),
            (
                "--name NAME",
                "Suggested machine name when signing in (default: this computer's name)",
            ),
            ("--share only-me|anyone", SHARE_HELP),
            (
                "--concurrency N",
                "How many jobs to run at once (default: 2 with 8 or more CPU cores, otherwise 1)",
            ),
            (
                "--events",
                "For apps that run connect: JSON events on stdout, one per line, and `pause` or `resume` on stdin",
            ),
        ],
    ),
    (
        "init",
        "Route this repo's GitHub Actions jobs through Kinhin Relay, so they run on your machine when it's online. Edits workflow files; never commits.",
        "kinhin-relay init [--plan] [--apply <jobs>] [--exact] [--allow-deploy <jobs>] [--json]",
        &[
            (
                "--plan",
                "List every job and whether it can be routed. Changes nothing.",
            ),
            (
                "--apply JOBS",
                "Route these jobs without prompting: comma-separated ids or file:job, or `all` for every ready job",
            ),
            (
                "--exact",
                "Keep each job's runs-on label under its provider instead of writing its shape (os, arch, cpus), so only that provider and your machines take it",
            ),
            (
                "--allow-deploy JOBS",
                "Let these jobs be routed even though they look like deploy jobs. The machine gets their secrets and cloud access",
            ),
            (
                "--json",
                "Print the result as JSON (with --plan or --apply)",
            ),
        ],
    ),
    (
        "login",
        "Sign this machine in without putting it online. You pick its workspaces when you approve it. Run `kinhin-relay connect` afterwards to take jobs.",
        "kinhin-relay login [--server URL] [--name NAME] [--share only-me|anyone]",
        &[
            ("--server URL", SERVER_HELP),
            (
                "--name NAME",
                "Suggested machine name (default: this computer's name)",
            ),
            ("--share only-me|anyone", SHARE_HELP),
        ],
    ),
    (
        "whoami",
        "Show which machine this computer is signed in as and the workspaces it's in, checked with the gateway.",
        "kinhin-relay whoami [--server URL] [--json]",
        &[
            (
                "--server URL",
                "Only report a sign-in for this Kinhin Relay URL (default: the saved one)",
            ),
            ("--json", "Print the result as JSON"),
        ],
    ),
    (
        "pause",
        "Stop new jobs routing to this machine. It stays connected and finishes a job it's running.",
        "kinhin-relay pause",
        &[],
    ),
    (
        "resume",
        "Let jobs route to this machine again after `kinhin-relay pause`.",
        "kinhin-relay resume",
        &[],
    ),
];

fn usage() -> String {
    let width = COMMANDS.iter().map(|c| c.0.len()).max().unwrap_or(0);
    let mut out = format!(
        "Run your CI jobs on your own machine through the Kinhin Relay gateway. (kinhin-relay {VERSION})\n\nUsage: kinhin-relay <command> [options]\n\nCommands:\n"
    );
    for (name, about, _, _) in COMMANDS {
        out.push_str(&format!("  {name:<width$}  {about}\n"));
    }
    out.push_str("\nRun `kinhin-relay <command> --help` for a command's options.");
    out
}

fn command_help(name: &str) -> Option<String> {
    let (_, about, usage, options) = COMMANDS.iter().find(|c| c.0 == name)?;
    let mut out = format!("{about}\n\nUsage: {usage}\n");
    if !options.is_empty() {
        let width = options.iter().map(|o| o.0.len()).max().unwrap_or(0);
        out.push_str("\nOptions:\n");
        for (flag, help) in *options {
            out.push_str(&format!("  {flag:<width$}  {help}\n"));
        }
    }
    Some(out.trim_end().to_string())
}

fn signed_in() -> Result<credentials::Credentials, error::Error> {
    credentials::read()
        .map_err(|e| error::Error::new("CREDENTIALS_UNREADABLE", e.to_string()))?
        .ok_or_else(|| {
            error::Error::new(
                "NOT_SIGNED_IN",
                "Not signed in. Run `kinhin-relay login` or `kinhin-relay connect` to sign in.",
            )
        })
}

/// Runs a command that only talks to the gateway, off the async runtime.
async fn plain(f: impl FnOnce() -> Result<(), error::Error> + Send + 'static) -> i32 {
    match sys::blocking(f).await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (command, rest) = args
        .split_first()
        .map_or(("", &[][..]), |(c, r)| (c.as_str(), r));
    let rest = rest.to_vec();
    let wants_help = rest.iter().any(|a| a == "--help" || a == "-h");
    let code = match command {
        "--version" | "-v" => {
            println!("{VERSION}");
            0
        }
        "" | "--help" | "-h" | "help" => {
            match rest.first().and_then(|c| command_help(c)) {
                Some(help) => println!("{help}"),
                None => println!("{}", usage()),
            }
            0
        }
        name if wants_help && command_help(name).is_some() => {
            println!("{}", command_help(name).unwrap_or_default());
            0
        }
        "connect" => match connect::Args::parse(&rest) {
            Ok(args) => connect::command(args).await,
            Err(e) => {
                if rest.iter().any(|a| a == "--events") {
                    events::start();
                    events::emit(&events::Event::error(e.code, e.message.clone()));
                }
                eprintln!("{e}");
                1
            }
        },
        "login" => connect::login_command(&rest).await,
        "whoami" => match sys::blocking(move || whoami::command(&rest)).await {
            Ok(code) => code,
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },
        "pause" | "resume" => {
            let paused = command == "pause";
            plain(move || pause::command(&signed_in()?, paused)).await
        }
        "init" => init::command(&rest).await,
        other => {
            eprintln!("Unknown command {other:?}.\n\n{}", usage());
            2
        }
    };
    live::end();
    // Exit here rather than return: the runtime would otherwise wait on a blocking read of stdin.
    std::process::exit(code)
}
