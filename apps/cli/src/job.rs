//! Runs the job a `run` or `run_forge` message hands the machine, on this machine: GitHub's in a
//! slot's copy of actions/runner, another forge's with that forge's own runner in the slot's folder.

use crate::connection::{Report, Run, Runner};
use crate::events;
use crate::forge_runner::{self, ForgeRunner};
use crate::history;
use crate::jit_config;
use crate::protocol::{JobState, JobUpdate, JobUsage};
use crate::usage::{self, Source};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Notify;

const JOB_STATE: [&str; 4] = ["_work", ".runner", ".credentials", ".credentials_rsaparams"];
// Only what the runner needs, so the CLI's own secrets don't reach workflow steps.
const RUNNER_ENV: [&str; 8] = [
    "HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "TMPDIR", "SHELL",
];

/// How long a runner that never got a job has to exit once asked to.
const EXIT_GRACE: Duration = Duration::from_secs(10);

/// The runner's own name for the job and the result, once it prints them.
type RunnerResult = Arc<Mutex<Option<(String, String)>>>;

/// What another forge's runner needs watched beyond GitHub's.
struct ForgeWatch {
    /// Kept out of everything the runner prints.
    token: String,
    /// Holds the token, and goes once the runner has its job.
    secret_file: PathBuf,
    wait: Duration,
    has_job: AtomicBool,
    got_job: Notify,
}

impl ForgeWatch {
    fn new(token: String, secret_file: PathBuf, wait: Duration) -> Arc<Self> {
        Arc::new(ForgeWatch {
            token,
            secret_file,
            wait,
            has_job: AtomicBool::new(false),
            got_job: Notify::new(),
        })
    }
}

/// Runs the job and reports each update. `prefix` goes in front of each line of its output.
/// `dir` is the slot's folder: for GitHub's jobs its copy of actions/runner, holding run.sh.
/// `downloads` is where other forges' runners are kept.
pub async fn run(
    dir: PathBuf,
    downloads: &Path,
    run: Run,
    slot: u32,
    prefix: String,
    report: Report,
    slot_note: String,
) {
    let route_id = run.route_id.clone();
    let update = |state, message: Option<String>, usage: Option<JobUsage>| JobUpdate {
        route_id: route_id.clone(),
        state,
        message,
        usage,
    };
    let refuse = |message: String| report(update(JobState::Failed, Some(message), None));
    // Nothing runs on a config that points GitHub's runner anywhere but GitHub, or another
    // forge's at an address its token isn't safe on.
    let checked = match &run.runner {
        Runner::GitHub { jit_config } => jit_config::check(jit_config, &route_id),
        Runner::Forge(runner) => forge_runner::check(runner, &route_id)
            .map(|()| run.job.as_ref().map(|job| job.repo.clone())),
    };
    let repo = match checked {
        Err(reason) => {
            refuse(format!("Refused the job's runner config: {reason}."));
            return;
        }
        Ok(repo) => repo,
    };
    if let Some(name) = &repo {
        events::log(&format!("Job {route_id}{slot_note} is from {name}"));
        events::emit(&events::Event::JobRepo {
            route_id: route_id.to_string(),
            repo: name.to_string(),
        });
    }

    if matches!(run.runner, Runner::Forge(_))
        && let Err(e) = forge_runner::private_dir(&dir)
    {
        refuse(format!("Couldn't create {}: {e}", dir.display()));
        return;
    }
    if !take_lock(&dir.join("job.lock")) {
        refuse(format!(
            "Another job is using the runner in {}.",
            dir.display()
        ));
        return;
    }
    clean(&dir, &run.runner).await;
    let (mut command, forge) = match &run.runner {
        Runner::GitHub { jit_config } => {
            let mut command = Command::new(dir.join("run.sh"));
            command.args(["--jitconfig", jit_config]);
            (command, None)
        }
        Runner::Forge(runner) => match forge_command(runner, &dir, downloads).await {
            Ok((command, watch)) => (command, Some(watch)),
            Err(e) => {
                clean(&dir, &run.runner).await;
                let _ = std::fs::remove_file(dir.join("job.lock"));
                refuse(e.message);
                return;
            }
        },
    };
    command
        .current_dir(&dir)
        .env_clear()
        .envs(
            RUNNER_ENV
                .iter()
                .filter_map(|k| std::env::var_os(k).map(|v| (k, v))),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let runner_result: RunnerResult = Arc::default();
    let mut started = None;
    let result = match command.spawn() {
        Err(e) => update(
            JobState::Failed,
            Some(format!("Could not start the runner: {e}")),
            None,
        ),
        Ok(mut child) => {
            report(update(JobState::Started, None, None));
            started = Some((
                events::now_iso(),
                history::now_ms(),
                std::time::Instant::now(),
            ));
            let source = match child.id() {
                Some(pid) => Some(Source::Tree {
                    pid,
                    cpus: crate::sys::cpu_count(),
                    memory_mb: (crate::sys::total_memory().await as f64 / 1024.0 / 1024.0).round()
                        as u64,
                }),
                None => None,
            };
            let sampler = source.map(usage::sample);
            let out = child.stdout.take().map(|s| {
                let watch = Some((route_id.clone(), runner_result.clone()));
                forward(s, prefix.clone(), false, watch, forge.clone())
            });
            let err = child.stderr.take().map(|s| {
                // The other forges' runners log to stderr.
                let watch = forge
                    .is_some()
                    .then(|| (route_id.clone(), runner_result.clone()));
                forward(s, prefix, true, watch, forge.clone())
            });
            let status = match &forge {
                Some(forge) => wait_for_job(&mut child, forge).await,
                None => child.wait().await,
            };
            for task in [out, err].into_iter().flatten() {
                let _ = task.await;
            }
            let usage = match sampler {
                Some((stop, task)) => {
                    let _ = stop.send(());
                    task.await.ok().flatten()
                }
                None => None,
            };
            let no_job = forge
                .as_ref()
                .is_some_and(|f| !f.has_job.load(Ordering::SeqCst));
            match status {
                Ok(s) if no_job && (s.success() || s.signal().is_some()) => update(
                    JobState::Failed,
                    Some(
                        "The runner stopped without getting a job. The job was probably cancelled."
                            .into(),
                    ),
                    usage,
                ),
                Ok(s) if s.success() => update(JobState::Finished, None, usage),
                Ok(s) => {
                    let message = match s.signal() {
                        Some(sig) => format!("The runner was stopped by {}", signal_name(sig)),
                        None => format!("The runner exited with {}", s.code().unwrap_or(-1)),
                    };
                    update(JobState::Failed, Some(message), usage)
                }
                Err(e) => update(JobState::Failed, Some(e.to_string()), usage),
            }
        }
    };

    clean(&dir, &run.runner).await;
    let _ = std::fs::remove_file(dir.join("job.lock"));
    if let Some((started_at, started_at_ms, clock)) = started {
        let entry = history::Entry::from(history::Finished {
            route_id: &route_id,
            repo,
            job: run.job.as_ref(),
            runner_result: runner_result.lock().unwrap().take(),
            state: result.state.clone(),
            message: result.message.clone(),
            slot,
            started_at,
            started_at_ms,
            duration_ms: clock.elapsed().as_millis() as u64,
            usage: result.usage.clone(),
        });
        history::append(&history::path(), &entry);
        events::emit(&events::Event::JobEnd(entry));
    }
    report(result);
}

/// The other forge's runner, ready to start.
async fn forge_command(
    runner: &ForgeRunner,
    dir: &Path,
    downloads: &Path,
) -> Result<(Command, Arc<ForgeWatch>), crate::error::Error> {
    let (r, d, root) = (runner.clone(), dir.to_path_buf(), downloads.to_path_buf());
    let start = crate::sys::blocking(move || forge_runner::prepare(&r, &d, &root)).await?;
    let mut command = Command::new(&start.program);
    command.args(&start.args);
    let watch = ForgeWatch::new(
        runner.token.clone(),
        start.secret_file,
        forge_runner::JOB_WAIT,
    );
    Ok((command, watch))
}

/// Waits for the runner to exit. One that gets no job in time is told to stop, so its slot frees up.
async fn wait_for_job(
    child: &mut Child,
    forge: &ForgeWatch,
) -> std::io::Result<std::process::ExitStatus> {
    tokio::select! {
        status = child.wait() => return status,
        () = forge.got_job.notified() => {
            // The runner has read it, and the job's steps could too.
            let _ = std::fs::remove_file(&forge.secret_file);
            return child.wait().await;
        }
        () = tokio::time::sleep(forge.wait) => {}
    }
    if let Some(pid) = child.id() {
        // SAFETY: the child hasn't been waited for, so the pid is still its own.
        unsafe { libc::kill(pid as i32, libc::SIGTERM) };
    }
    match tokio::time::timeout(EXIT_GRACE, child.wait()).await {
        Ok(status) => status,
        // A job that came at the last moment is stopping with it, and gets to say so.
        Err(_) if forge.has_job.load(Ordering::SeqCst) => child.wait().await,
        Err(_) => {
            let _ = child.start_kill();
            child.wait().await
        }
    }
}

fn signal_name(sig: i32) -> String {
    match sig {
        libc::SIGINT => "SIGINT".into(),
        libc::SIGTERM => "SIGTERM".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGHUP => "SIGHUP".into(),
        other => format!("signal {other}"),
    }
}

/// The runner's output, line by line with `prefix`, to stderr when stdout carries events. With
/// `watch` set, the runner's line for how the job ended is kept for the history and
/// becomes a `job-result` event.
fn forward<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    stream: R,
    prefix: String,
    is_err: bool,
    watch: Option<(String, RunnerResult)>,
    forge: Option<Arc<ForgeWatch>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(mut line)) = lines.next_line().await {
            if let Some(forge) = &forge {
                line = forge_runner::redact(&line, &forge.token);
                if forge_runner::took_job(&line) && !forge.has_job.swap(true, Ordering::SeqCst) {
                    forge.got_job.notify_one();
                }
            }
            let ended = match &forge {
                Some(_) => forge_runner::job_result(&line),
                None => job_result(&line),
            };
            if let Some((route_id, kept)) = &watch
                && let Some((job, result)) = ended
            {
                *kept.lock().unwrap() = Some((job.clone(), result.to_string()));
                events::emit(&events::Event::JobResult {
                    route_id: route_id.to_string(),
                    job,
                    result: result.to_string(),
                });
            }
            if is_err || events::on() {
                eprintln!("{prefix}{line}");
            } else {
                println!("{prefix}{line}");
            }
        }
    })
}

/// The job's name and result from the runner's last line for it, such as
/// `2026-11-18 01:02:03Z: Job test completed with result: Failed`. The result is GitHub's:
/// Succeeded, Failed, Canceled and so on.
fn job_result(line: &str) -> Option<(String, &str)> {
    let (head, result) = line.rsplit_once(" completed with result: ")?;
    let (_, job) = head.split_once(": Job ")?;
    Some((job.to_string(), result.trim()))
}

/// Off the runtime's thread: `_work` can hold a whole checkout and its build output.
async fn clean(dir: &Path, runner: &Runner) {
    let dir = dir.to_path_buf();
    let github = matches!(runner, Runner::GitHub { .. });
    let _ = tokio::task::spawn_blocking(move || {
        if !github {
            return forge_runner::clean(&dir);
        }
        for name in JOB_STATE {
            let path = dir.join(name);
            let _ = std::fs::remove_dir_all(&path).or_else(|_| std::fs::remove_file(&path));
        }
    })
    .await;
}

/// A symlink to our pid, the same lock older (TypeScript) versions take. A lock left by a process
/// that has exited is taken over.
pub fn take_lock(lock: &Path) -> bool {
    for _ in 0..2 {
        match std::os::unix::fs::symlink(std::process::id().to_string(), lock) {
            Ok(()) => return true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if lock_holder(lock).is_some() {
                    return false;
                }
                let _ = std::fs::remove_file(lock);
            }
            Err(_) => return false,
        }
    }
    false
}

/// The pid of the live process holding a lock, or None.
pub fn lock_holder(lock: &Path) -> Option<i32> {
    let pid: i32 = std::fs::read_link(lock).ok()?.to_str()?.parse().ok()?;
    // SAFETY: kill with signal 0 only checks the process exists.
    let alive = pid > 0
        && (unsafe { libc::kill(pid, 0) } == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM));
    alive.then_some(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_runners_job_result() {
        assert_eq!(
            job_result("2026-11-18 01:02:03Z: Job test completed with result: Failed"),
            Some(("test".into(), "Failed"))
        );
        assert_eq!(
            job_result(
                "2026-11-18 01:02:03Z: Job build (macos, 18) completed with result: Succeeded"
            ),
            Some(("build (macos, 18)".into(), "Succeeded"))
        );
        assert_eq!(job_result("2026-11-18 01:02:03Z: Running job: test"), None);
        assert_eq!(job_result("Step completed with result: Failed"), None);
    }

    /// Runs a script as another forge's runner: how it exited, whether it had a job, whether the
    /// token's file is left.
    async fn watch(script: &str, wait: Duration) -> (std::process::ExitStatus, bool, bool) {
        let dir = forge_runner::tests::temp();
        let secret_file = dir.join("secret");
        std::fs::write(&secret_file, "token").unwrap();
        let forge = ForgeWatch::new("a-long-token".into(), secret_file.clone(), wait);
        let mut child = Command::new("sh")
            .args(["-c", script])
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = child.stderr.take().unwrap();
        let output = forward(stderr, String::new(), true, None, Some(forge.clone()));
        let status = wait_for_job(&mut child, &forge).await.unwrap();
        let _ = output.await;
        let left = secret_file.exists();
        std::fs::remove_dir_all(&dir).unwrap();
        (status, forge.has_job.load(Ordering::SeqCst), left)
    }

    #[tokio::test]
    async fn stops_a_runner_whose_job_never_comes() {
        let started = std::time::Instant::now();
        let (status, had_job, _) = watch("exec sleep 30", Duration::from_millis(200)).await;
        assert_eq!(status.signal(), Some(libc::SIGTERM));
        assert!(!had_job);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn lets_a_job_outlast_the_wait_and_drops_its_token() {
        let script = "echo 'msg=\"task started\"' >&2; sleep 1; exit 0";
        let (status, had_job, token_left) = watch(script, Duration::from_millis(500)).await;
        assert!(status.success() && had_job);
        assert!(!token_left);
    }

    #[test]
    fn locks_and_takes_over_stale_locks() {
        let dir = std::env::temp_dir().join(format!("rr-lock-{}", fastrand::u32(..)));
        std::fs::create_dir_all(&dir).unwrap();
        let lock = dir.join("job.lock");
        assert!(take_lock(&lock));
        assert_eq!(lock_holder(&lock), Some(std::process::id() as i32));
        assert!(!take_lock(&lock));
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink("999999999", &lock).unwrap();
        assert!(take_lock(&lock));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
