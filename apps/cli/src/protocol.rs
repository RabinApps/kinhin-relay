//! The machine socket, protocol version 2 (packages/machine-protocol/src/contract/socket.ts): Effect
//! RPC's JSON envelope over the WebSocket. `connect` keeps its own messages below and this module
//! turns them into requests and reads the gateway's frames back into them. The gateway side stays
//! in TypeScript.

use crate::forge_runner::ForgeRunner;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};

pub const PROTOCOL_VERSION: u32 = 2;

/// The program on the machine, as `Connect` names it.
pub const CLIENT_NAME: &str = "kinhin-relay";

/// The pool ids this CLI announces: the machine itself, and its VM per job when it has one.
pub const HOST_POOL: &str = "host";
pub const VM_POOL: &str = "vm";

static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_cores: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
}

/// Where a VM-per-job place runs, beside the machine's own OS.
#[derive(Serialize, Clone, Debug)]
pub struct Place {
    pub os: &'static str,
    pub arch: &'static str,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VmSize {
    pub cpus: u32,
    pub memory_gb: u32,
    /// How much each repo's tool cache may hold, kept between jobs; 0 with `--no-cache`.
    pub cache_gb: u64,
    /// The size of each repo's Docker disk, kept between jobs; 0 when Docker starts empty.
    pub docker_cache_gb: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub machine_id: String,
    pub os: &'static str,
    pub arch: &'static str,
    pub runner_version: String,
    pub cli_version: String,
    /// The Mac app's version, when the Mac app runs this CLI.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mac_app_version: Option<String>,
    pub device: Device,
    pub rotates_token: bool,
    /// Always true: this CLI reads `waiting` messages.
    pub hears_waiting: bool,
    pub slots: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isolated: Option<Place>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vm: Option<VmSize>,
    /// The other forges whose jobs this machine runs, as capabilities such as `forge:gitea`.
    #[serde(skip)]
    pub forges: Vec<&'static str>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    Started,
    Finished,
    Failed,
}

/// Free and total space on the disk the runner works on, in MB.
#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Disk {
    pub free_mb: u64,
    pub total_mb: u64,
}

/// A `job` message without its envelope.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JobUpdate {
    pub route_id: String,
    pub state: JobState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<JobUsage>,
}

/// CPU (a 0-1 share of what the job could use) and memory, sampled while the runner ran.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JobUsage {
    pub cpu_p95: f64,
    pub cpu_peak: f64,
    pub memory_p95_mb: u64,
    pub memory_peak_mb: u64,
    pub cpus: u32,
    pub memory_mb: u64,
    pub samples: u32,
}

// Hello is much bigger than the rest, but it's sent once per connection, so boxing it buys nothing.
#[allow(clippy::large_enum_variant)]
#[derive(Serialize, Debug)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MachineMessage {
    Hello(Hello),
    Status {
        state: &'static str,
        running: u32,
        #[serde(rename = "runnerVersion", skip_serializing_if = "Option::is_none")]
        runner_version: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        disk: Option<Disk>,
    },
    Job(JobUpdate),
    TokenSaved,
}

impl MachineMessage {
    /// The request this message becomes, as one JSON text frame.
    pub fn encode(&self) -> String {
        let id = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed).to_string();
        let (tag, payload) = match self {
            MachineMessage::Hello(hello) => ("Connect", connect_payload(hello)),
            MachineMessage::Status {
                running,
                runner_version,
                disk,
                ..
            } => {
                let mut payload = json!({ "pools": [{ "id": HOST_POOL, "running": running }] });
                if let Some(version) = runner_version {
                    payload["runnerVersion"] = json!(version);
                }
                if let Some(disk) = disk {
                    payload["disk"] = json!(disk);
                }
                ("Status", payload)
            }
            MachineMessage::Job(update) => ("JobUpdate", json!(update)),
            MachineMessage::TokenSaved => ("TokenSaved", json!({})),
        };
        json!({ "_tag": "Request", "id": id, "tag": tag, "payload": payload, "headers": [] })
            .to_string()
    }
}

/// `Connect`'s payload: the machine is the first pool, and its VM per job, if any, the second.
fn connect_payload(hello: &Hello) -> Value {
    let mut pools = vec![json!({
        "id": HOST_POOL,
        "os": hello.os,
        "arch": hello.arch,
        "labels": [],
        "slots": hello.slots,
    })];
    if let Some(place) = &hello.isolated {
        let mut pool = json!({
            "id": VM_POOL,
            "os": place.os,
            "arch": place.arch,
            "labels": [],
            // The machine's slots are shared with its VMs, so they're counted once, on the host.
            "slots": 0,
        });
        if let Some(vm) = &hello.vm {
            pool["vm"] = json!(vm);
        }
        pools.push(pool);
    }
    let mut capabilities = vec!["hearsWaiting"];
    if hello.rotates_token {
        capabilities.insert(0, "rotatesToken");
    }
    capabilities.extend(&hello.forges);
    json!({
        "protocol": PROTOCOL_VERSION,
        "machineId": hello.machine_id,
        "client": { "name": CLIENT_NAME, "version": hello.cli_version },
        "runnerVersion": hello.runner_version,
        "device": hello.device,
        "pools": pools,
        "capabilities": capabilities,
    })
}

/// Which job a `run` message hands the machine, when the gateway knows.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunJob {
    pub name: String,
    pub workflow: Option<String>,
    pub repo: String,
    pub url: String,
    #[serde(default = "first_attempt")]
    pub run_attempt: u32,
    /// The median of the job's recent successful runs on this machine.
    pub typical_ms: Option<u64>,
    /// Whether the job may save to the repo's tool cache. Otherwise a VM gets it read-only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub saves_cache: bool,
}

fn first_attempt() -> u32 {
    1
}

impl RunJob {
    /// The `job` of a `run` message, or None when it's missing or unreadable.
    pub fn read(value: Option<Value>) -> Option<RunJob> {
        serde_json::from_value(value?).ok()
    }
}

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GatewayMessage {
    Run {
        #[serde(rename = "routeId")]
        route_id: String,
        #[serde(rename = "jitConfig")]
        jit_config: String,
        #[serde(default)]
        isolated: bool,
        /// Read with `RunJob::read`, so a job the CLI can't read never refuses the run.
        #[serde(default)]
        job: Option<Value>,
    },
    /// Another forge's job: start that forge's own runner for one job.
    RunForge {
        #[serde(rename = "routeId")]
        route_id: String,
        runner: ForgeRunner,
        #[serde(default)]
        isolated: bool,
        #[serde(default)]
        job: Option<Value>,
    },
    Error {
        code: String,
        message: String,
    },
    Paused {
        paused: bool,
        by: Option<String>,
    },
    Token {
        token: String,
    },
    /// How many jobs are waiting for a slot on this machine, the longest-waiting of them, and
    /// when jobs in the last hour went elsewhere because every slot was busy.
    Waiting {
        jobs: u32,
        #[serde(default)]
        queue: Vec<QueueEntry>,
        #[serde(default)]
        spilled: Vec<u64>,
    },
}

/// A job waiting for a slot: its repo, since when in ms since the epoch, and its name and workflow
/// once the gateway knows which job it is.
#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
pub struct QueueEntry {
    pub repo: String,
    pub since: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
}

/// The messages in a text frame from the gateway, or why it was rejected. A `Chunk` carries
/// stream items, a failed `Exit` is the gateway refusing a request, and the rest (a successful
/// `Exit`, `Pong`) carry nothing. Items of a type this CLI doesn't know are skipped.
pub fn parse_gateway(frame: &str) -> Result<Vec<GatewayMessage>, (&'static str, String)> {
    let value: Value = serde_json::from_str(frame).map_err(|e| ("invalid_json", e.to_string()))?;
    match value.get("_tag").and_then(Value::as_str) {
        Some("Chunk") => {
            let values = value
                .get("values")
                .and_then(Value::as_array)
                .ok_or(("invalid_message", "a chunk needs values".to_string()))?;
            values.iter().filter_map(read_item).collect()
        }
        Some("Exit") => Ok(refusal(&value).into_iter().collect()),
        Some(_) => Ok(Vec::new()),
        None => Err(("invalid_message", "a frame needs a _tag".into())),
    }
}

/// The `ProtocolError` in a failed `Exit`, as an `Error` message.
fn refusal(exit: &Value) -> Option<GatewayMessage> {
    let error = exit
        .pointer("/exit/cause")?
        .as_array()?
        .iter()
        .find_map(|cause| cause.get("error"))?;
    Some(GatewayMessage::Error {
        code: error.get("code")?.as_str()?.to_string(),
        message: error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

/// One stream item as this CLI's message; None for a type it doesn't know.
fn read_item(item: &Value) -> Option<Result<GatewayMessage, (&'static str, String)>> {
    let text = |key: &str| item.get(key).and_then(Value::as_str).map(str::to_string);
    let message = match item.get("type").and_then(Value::as_str)? {
        "run" => {
            let (Some(route_id), Some(jit_config)) = (text("routeId"), text("jitConfig")) else {
                return Some(Err((
                    "invalid_message",
                    "a run needs routeId and jitConfig".into(),
                )));
            };
            if route_id.is_empty() || jit_config.is_empty() {
                return Some(Err((
                    "invalid_message",
                    "routeId and jitConfig can't be empty".into(),
                )));
            }
            GatewayMessage::Run {
                route_id,
                jit_config,
                isolated: text("poolId").as_deref() == Some(VM_POOL),
                job: item.get("job").cloned(),
            }
        }
        "run_forge" => {
            // The reason never quotes the item, which holds the runner's token.
            let runner = item
                .get("runner")
                .and_then(|r| serde_json::from_value(r.clone()).ok());
            let (Some(route_id), Some(runner)) =
                (text("routeId").filter(|id| !id.is_empty()), runner)
            else {
                return Some(Err((
                    "invalid_message",
                    "a run_forge needs routeId and a runner this version can read".into(),
                )));
            };
            GatewayMessage::RunForge {
                route_id,
                runner,
                isolated: text("poolId").as_deref() == Some(VM_POOL),
                job: item.get("job").cloned(),
            }
        }
        "paused" => GatewayMessage::Paused {
            paused: item.get("paused").and_then(Value::as_bool).unwrap_or(false),
            by: text("by"),
        },
        "token" => GatewayMessage::Token {
            token: text("token")?,
        },
        "waiting" => match serde_json::from_value(item.clone()) {
            Ok(waiting) => waiting,
            Err(e) => return Some(Err(("invalid_message", e.to_string()))),
        },
        "upgrade_required" => GatewayMessage::Error {
            code: "upgrade_required".into(),
            message: text("message").unwrap_or_default(),
        },
        _ => return None,
    };
    Some(Ok(message))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(message: MachineMessage) -> Value {
        serde_json::from_str(&message.encode()).unwrap()
    }

    fn hello() -> Hello {
        Hello {
            machine_id: "mch_1".into(),
            os: "macos",
            arch: "arm64",
            runner_version: "2.330.0".into(),
            cli_version: "0.13.0".into(),
            mac_app_version: None,
            device: Device {
                kind: "laptop",
                chip: Some("Apple M3 Pro".into()),
                ..Device::default()
            },
            rotates_token: true,
            hears_waiting: true,
            slots: 2,
            isolated: Some(Place {
                os: "linux",
                arch: "arm64",
            }),
            vm: Some(VmSize {
                cpus: 4,
                memory_gb: 8,
                cache_gb: 10,
                docker_cache_gb: 0,
            }),
            forges: vec!["forge:gitea"],
        }
    }

    #[test]
    fn connects_with_the_machine_and_its_vm_as_pools() {
        let sent = request(MachineMessage::Hello(hello()));
        assert_eq!(sent["_tag"], "Request");
        assert_eq!(sent["tag"], "Connect");
        assert!(sent["id"].is_string());
        assert_eq!(
            sent["payload"],
            json!({
                "protocol": 2,
                "machineId": "mch_1",
                "client": { "name": "kinhin-relay", "version": "0.13.0" },
                "runnerVersion": "2.330.0",
                "device": { "kind": "laptop", "chip": "Apple M3 Pro" },
                "pools": [
                    { "id": "host", "os": "macos", "arch": "arm64", "labels": [], "slots": 2 },
                    {
                        "id": "vm", "os": "linux", "arch": "arm64", "labels": [], "slots": 0,
                        "vm": { "cpus": 4, "memoryGb": 8, "cacheGb": 10, "dockerCacheGb": 0 },
                    },
                ],
                "capabilities": ["rotatesToken", "hearsWaiting", "forge:gitea"],
            })
        );
    }

    #[test]
    fn sends_status_job_updates_and_token_saved_as_requests() {
        let status = request(MachineMessage::Status {
            state: "busy",
            running: 1,
            runner_version: Some("2.331.0".into()),
            disk: Some(Disk {
                free_mb: 51_200,
                total_mb: 494_384,
            }),
        });
        assert_eq!(status["tag"], "Status");
        assert_eq!(
            status["payload"],
            json!({
                "pools": [{ "id": "host", "running": 1 }],
                "runnerVersion": "2.331.0",
                "disk": { "freeMb": 51_200, "totalMb": 494_384 },
            })
        );
        let job = request(MachineMessage::Job(JobUpdate {
            route_id: "rt_1".into(),
            state: JobState::Failed,
            message: Some("The runner exited with 1".into()),
            usage: None,
        }));
        assert_eq!(job["tag"], "JobUpdate");
        assert_eq!(
            job["payload"],
            json!({ "routeId": "rt_1", "state": "failed", "message": "The runner exited with 1" })
        );
        let saved = request(MachineMessage::TokenSaved);
        assert_eq!(saved["tag"], "TokenSaved");
        assert_ne!(saved["id"], job["id"], "each request has its own id");
    }

    fn chunk(items: Value) -> String {
        json!({ "_tag": "Chunk", "requestId": "1", "values": items }).to_string()
    }

    #[test]
    fn reads_every_item_of_a_chunk_and_skips_unknown_ones() {
        let messages = parse_gateway(&chunk(json!([
            { "type": "run", "routeId": "r1", "poolId": "vm", "jitConfig": "abc",
              "job": { "name": "test", "workflow": "CI", "repo": "acme/app",
                       "url": "https://github.com/acme/app/actions/runs/42/job/7",
                       "runAttempt": 1, "typicalMs": 312_000 } },
            { "type": "paused", "paused": true, "by": "octocat", "message": "Paused by octocat." },
            { "type": "token", "token": "rrm_new" },
            { "type": "waiting", "jobs": 1, "queue": [{ "repo": "octo/app", "since": 5 }],
              "spilled": [4], "message": "1 job is waiting." },
            { "type": "job_finished", "routeId": "r1", "jobId": 7, "conclusion": "success",
              "message": "test passed." },
            { "type": "something_new" },
        ])))
        .unwrap();
        assert_eq!(messages.len(), 4);
        let GatewayMessage::Run { isolated, job, .. } = &messages[0] else {
            panic!("a run comes first");
        };
        assert!(isolated);
        assert_eq!(RunJob::read(job.clone()).unwrap().typical_ms, Some(312_000));
        assert!(
            matches!(&messages[1], GatewayMessage::Paused { paused: true, by: Some(by) } if by == "octocat")
        );
        assert!(matches!(&messages[2], GatewayMessage::Token { token } if token == "rrm_new"));
        assert!(matches!(
            &messages[3],
            GatewayMessage::Waiting { jobs: 1, .. }
        ));
    }

    #[test]
    fn reads_another_forges_run_without_showing_its_token() {
        let mut item = json!({
            "type": "run_forge", "routeId": "r1", "poolId": "host",
            "runner": { "forge": "gitea", "server": "https://git.example.com", "id": "7",
                        "uuid": "u-1", "token": "s3cret-token", "name": "relay-r1", "label": "rr-r1" },
            "job": { "name": "test", "workflow": null, "repo": "acme/app",
                     "url": "https://git.example.com/acme/app/actions/runs/1", "runAttempt": 1,
                     "typicalMs": null },
        });
        let messages = parse_gateway(&chunk(json!([item]))).unwrap();
        assert!(!format!("{messages:?}").contains("s3cret"));
        let GatewayMessage::RunForge {
            runner,
            isolated,
            job,
            ..
        } = &messages[0]
        else {
            panic!("a run_forge");
        };
        assert_eq!(runner.token, "s3cret-token");
        assert!(!isolated);
        assert!(RunJob::read(job.clone()).is_some());
        item["runner"]["forge"] = "s3cret-token".into();
        let (code, reason) = parse_gateway(&chunk(json!([item]))).unwrap_err();
        assert_eq!(code, "invalid_message");
        assert!(!reason.contains("s3cret"));
    }

    #[test]
    fn a_run_on_the_machine_itself_isnt_isolated() {
        let messages = parse_gateway(&chunk(json!([
            { "type": "run", "routeId": "r1", "poolId": "host", "jitConfig": "abc" }
        ])))
        .unwrap();
        assert!(matches!(
            messages[0],
            GatewayMessage::Run {
                isolated: false,
                ..
            }
        ));
        let empty = parse_gateway(&chunk(json!([
            { "type": "run", "routeId": "", "poolId": "host", "jitConfig": "abc" }
        ])));
        assert_eq!(empty.unwrap_err().0, "invalid_message");
    }

    #[test]
    fn reads_refusals_and_upgrade_requests_as_errors() {
        let refused = json!({
            "_tag": "Exit",
            "requestId": "1",
            "exit": { "_tag": "Failure", "cause": [{ "_tag": "Fail", "error": {
                "_tag": "ProtocolError", "code": "version_mismatch", "message": "expected 2" } }] },
        });
        let messages = parse_gateway(&refused.to_string()).unwrap();
        assert!(
            matches!(&messages[0], GatewayMessage::Error { code, .. } if code == "version_mismatch")
        );
        let upgrade = parse_gateway(&chunk(json!([
            { "type": "upgrade_required", "minimum": "1.0.0", "message": "Update to 1.0.0." }
        ])))
        .unwrap();
        assert!(
            matches!(&upgrade[0], GatewayMessage::Error { code, .. } if code == "upgrade_required")
        );
        let done = json!({ "_tag": "Exit", "requestId": "2", "exit": { "_tag": "Success" } });
        assert!(parse_gateway(&done.to_string()).unwrap().is_empty());
        assert!(parse_gateway(r#"{"_tag":"Pong"}"#).unwrap().is_empty());
        assert_eq!(
            parse_gateway(r#"{"v":1,"type":"run"}"#).unwrap_err().0,
            "invalid_message"
        );
        assert_eq!(parse_gateway("{").unwrap_err().0, "invalid_json");
    }
}
