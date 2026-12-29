/**
 * The machine socket, protocol version 2: what a machine client and the gateway send each other
 * over GET /api/machines/connect after the upgrade, as an Effect RPC group with JSON
 * serialization. Every frame is one JSON text message in Effect RPC's envelope:
 *
 * - The client sends `Request` (`id`, `tag`, `payload`, `headers`), `Ack`, `Interrupt` and `Ping`.
 * - The gateway sends `Chunk` (`requestId`, `values`) for the `Connect` stream, `Exit` to end a
 *   request, and `Pong`.
 *
 * The client's first request is `Connect`, whose stream stays open for the whole connection and
 * carries everything the gateway has to say: jobs to run, pause changes, a rotated token, waiting
 * jobs, finished jobs and a request to update. The other requests each end with an `Exit`.
 *
 * Clients skip stream items whose `type` they don't know and ignore fields they don't know.
 * Behavior that an older client would misread is only used when the client names its capability
 * in `Connect`.
 */
import * as Schema from "effect/Schema";
import { Rpc, RpcGroup } from "effect/rpc";

/** This protocol's version, the only one the gateway accepts. */
export const SOCKET_PROTOCOL = 2;

const Os = Schema.Literals(["linux", "macos", "windows"]);
const Arch = Schema.Literals(["x64", "arm64", "arm"]);
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }));
const Text = Schema.String.check(Schema.isMinLength(1));
// Disk and memory sizes, which have no useful upper bound.

const Megabytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What the client can do beyond the protocol's minimum. Unknown names are ignored. */
export const CAPABILITIES = {
  // Saves a rotated machine token (`token` items) and answers TokenSaved.
  rotatesToken: "rotatesToken",
  // Shows `waiting` items.
  hearsWaiting: "hearsWaiting",
  // Reads `job_finished` items.
  jobFinished: "jobFinished",
  // Runs another forge's jobs (`run_forge` items), one capability per forge.
  gitea: "forge:gitea",
  forgejo: "forge:forgejo",
  gitlab: "forge:gitlab",
} as const;

/** The program on the machine: `kinhin` or `kinhin-relay` (the CLI), and its version. */
export const SocketClient = Schema.Struct({ name: Text, version: Text }).annotate({
  identifier: "SocketClient",
});

/** The device, as the client read it. Every part but `kind` is optional. */
export const SocketDevice = Schema.Struct({
  kind: Schema.Literals(["laptop", "desktop", "server", "vm", "unknown"]),
  model: Schema.optionalKey(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
  chip: Schema.optionalKey(Schema.String),
  cpuCores: Schema.optionalKey(Count),
  memoryMb: Schema.optionalKey(Schema.Int),
  osVersion: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "SocketDevice" });

/**
 * One place the machine runs jobs, such as the Mac itself, a macOS VM per job or a Linux
 * container per job. `labels` are matched against a job's `machine` input. `vm` is each job's VM
 * or container size, when jobs run in one.
 */
export const SocketPool = Schema.Struct({
  id: Text,
  os: Os,
  arch: Arch,
  labels: Schema.Array(Text),
  slots: Count,
  vm: Schema.optionalKey(
    Schema.Struct({
      cpus: Count,
      memoryGb: Count,
      cacheGb: Schema.optionalKey(Count),
      dockerCacheGb: Schema.optionalKey(Count),
    }),
  ),
}).annotate({ identifier: "SocketPool" });

/**
 * The first request on a socket. The first pool is the machine itself, or the place most jobs
 * go. The stream it opens answers with items until the socket closes.
 */
export const ConnectPayload = Schema.Struct({
  protocol: Schema.Literal(SOCKET_PROTOCOL),
  machineId: Text,
  client: SocketClient,
  // The actions/runner version new jobs run on, such as "2.330.0".
  runnerVersion: Text,
  device: Schema.optionalKey(SocketDevice),
  pools: Schema.Array(SocketPool).check(Schema.isMinLength(1)),
  capabilities: Schema.Array(Schema.String),
}).annotate({ identifier: "ConnectPayload" });

/** How much CPU and memory a job used. CPU is a share (0 to 1) of what the job could use. */
export const SocketJobUsage = Schema.Struct({
  cpuP95: Schema.Number,
  cpuPeak: Schema.Number,
  memoryP95Mb: Schema.Int,
  memoryPeakMb: Schema.Int,
  cpus: Count,
  memoryMb: Schema.Int,
  samples: Count,
}).annotate({ identifier: "SocketJobUsage" });

/** The heartbeat: send at least every 30 seconds, and whenever a pool's running count changes. */
export const StatusPayload = Schema.Struct({
  pools: Schema.Array(Schema.Struct({ id: Text, running: Count })),
  // Set when the client updated the runner while connected.
  runnerVersion: Schema.optionalKey(Text),
  disk: Schema.optionalKey(Schema.Struct({ freeMb: Megabytes, totalMb: Megabytes })),
}).annotate({ identifier: "StatusPayload" });

/**
 * Progress of the runner the client started for a `run` item. `finished` means the runner exited
 * cleanly; the job's result comes in `job_finished`. `failed` means it couldn't start or exited
 * with an error. `declined` hands the job back before starting it (no disk, an image missing), and
 * the gateway sends it elsewhere at once.
 */
export const JobUpdatePayload = Schema.Struct({
  routeId: Text,
  state: Schema.Literals(["started", "finished", "failed", "declined"]),
  message: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(SocketJobUsage),
}).annotate({ identifier: "JobUpdatePayload" });

/** The job a `run` item hands the client, for it to show. */
export const SocketRunJob = Schema.Struct({
  name: Schema.String,
  workflow: Schema.NullOr(Schema.String),
  repo: Schema.String,
  url: Schema.String,
  runAttempt: Schema.Int,
  // The median of its recent successful runs here, in ms; null when it hasn't run here enough.
  typicalMs: Schema.NullOr(Schema.Int),
  // Whether the job may save to its repo's caches.
  savesCache: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "SocketRunJob" });

/** Run one job in a pool: start the runner with `jitConfig`, GitHub's one-job runner config. */
export const RunItem = Schema.Struct({
  type: Schema.Literal("run"),
  routeId: Text,
  poolId: Text,
  jitConfig: Text,
  job: Schema.optionalKey(SocketRunJob),
}).annotate({ identifier: "RunItem" });

/** The one-job runner to start for another forge's job, already registered with the forge. */
export const SocketForgeRunner = Schema.Struct({
  forge: Schema.Literals(["gitea", "forgejo", "gitlab"]),
  // The forge's address with no trailing slash.
  server: Text,
  // The runner's id and uuid on the forge. GitLab has no uuid.
  id: Text,
  uuid: Schema.NullOr(Text),
  token: Text,
  name: Text,
  // The label (GitLab: the tag) the job asks for.
  label: Text,
}).annotate({ identifier: "SocketForgeRunner" });

/**
 * Run one job of a Gitea, Forgejo or GitLab server in a pool: start that forge's own runner for a
 * single job with these credentials. Only sent to a client that named the forge's capability.
 */
export const RunForgeItem = Schema.Struct({
  type: Schema.Literal("run_forge"),
  routeId: Text,
  poolId: Text,
  runner: SocketForgeRunner,
  job: Schema.optionalKey(SocketRunJob),
}).annotate({ identifier: "RunForgeItem" });

/** The machine was paused or resumed. `message` is ready to show. */
export const PausedItem = Schema.Struct({
  type: Schema.Literal("paused"),
  paused: Schema.Boolean,
  by: Schema.NullOr(Schema.String),
  message: Schema.String,
}).annotate({ identifier: "PausedItem" });

/** A new machine token: save it, then send TokenSaved. Only with `rotatesToken`. */
export const TokenItem = Schema.Struct({ type: Schema.Literal("token"), token: Text }).annotate({
  identifier: "TokenItem",
});

/** A job waiting for a slot here. */
export const SocketQueueEntry = Schema.Struct({
  repo: Schema.String,
  since: Schema.Int,
  name: Schema.optionalKey(Schema.String),
  workflow: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "SocketQueueEntry" });

/**
 * Jobs waiting for a slot here, the longest-waiting few, and when jobs in the last hour went
 * elsewhere because every slot was busy (ms since the epoch). Only with `hearsWaiting`.
 */
export const WaitingItem = Schema.Struct({
  type: Schema.Literal("waiting"),
  jobs: Count,
  queue: Schema.Array(SocketQueueEntry),
  spilled: Schema.Array(Schema.Int),
  message: Schema.String,
}).annotate({ identifier: "WaitingItem" });

/** GitHub says a job this machine ran finished, with its conclusion. */
export const JobFinishedItem = Schema.Struct({
  type: Schema.Literal("job_finished"),
  routeId: Text,
  jobId: Schema.Int,
  // GitHub's conclusion, such as success, failure or cancelled.
  conclusion: Schema.String,
  message: Schema.String,
}).annotate({ identifier: "JobFinishedItem" });

/** This client is older than the Relay supports. The gateway closes the socket after it. */
export const UpgradeRequiredItem = Schema.Struct({
  type: Schema.Literal("upgrade_required"),
  minimum: Text,
  message: Schema.String,
}).annotate({ identifier: "UpgradeRequiredItem" });

/** Everything the `Connect` stream carries. */
export const SocketItem = Schema.Union([
  RunItem,
  RunForgeItem,
  PausedItem,
  TokenItem,
  WaitingItem,
  JobFinishedItem,
  UpgradeRequiredItem,
]).annotate({ identifier: "SocketItem" });

/** Why the gateway refused a request; it closes the socket after a refusal of `Connect`. */
export const ProtocolError = Schema.TaggedStruct("ProtocolError", {
  code: Schema.Literals(["version_mismatch", "invalid_message", "upgrade_required"]),
  message: Schema.String,
}).annotate({ identifier: "ProtocolError" });

/** The socket's requests. */
export class MachineSocket extends RpcGroup.make(
  Rpc.make("Connect", {
    payload: ConnectPayload,
    success: SocketItem,
    error: ProtocolError,
    stream: true,
  }),
  Rpc.make("Status", { payload: StatusPayload, error: ProtocolError }),
  Rpc.make("JobUpdate", { payload: JobUpdatePayload, error: ProtocolError }),
  Rpc.make("TokenSaved", { error: ProtocolError }),
) {}

// The envelope, for clients that write their own transport. Effect RPC's own client speaks it.
const RequestId = Schema.Union([Schema.String, Schema.Int]);

/**
 * A request. `tag` is Connect, Status, JobUpdate or TokenSaved; a gateway refuses one it doesn't
 * know without closing the socket, so a newer client can try a newer request.
 */
export const SocketRequest = Schema.TaggedStruct("Request", {
  id: RequestId,
  tag: Schema.String,
  payload: Schema.Unknown,
  headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
}).annotate({ identifier: "SocketRequest" });

export const SocketAck = Schema.TaggedStruct("Ack", { requestId: RequestId }).annotate({
  identifier: "SocketAck",
});

export const SocketInterrupt = Schema.TaggedStruct("Interrupt", {
  requestId: RequestId,
  interruptors: Schema.Array(Schema.Number),
}).annotate({ identifier: "SocketInterrupt" });

export const SocketPing = Schema.TaggedStruct("Ping", {}).annotate({ identifier: "SocketPing" });

/** Every frame a client sends. */
export const SocketClientFrame = Schema.Union([
  SocketRequest,
  SocketAck,
  SocketInterrupt,
  SocketPing,
]).annotate({ identifier: "SocketClientFrame" });

export const SocketChunk = Schema.TaggedStruct("Chunk", {
  requestId: RequestId,
  values: Schema.Array(SocketItem).check(Schema.isMinLength(1)),
}).annotate({ identifier: "SocketChunk" });

// `value` is left out: no request answers with one.
export const ExitSuccess = Schema.TaggedStruct("Success", {}).annotate({
  identifier: "ExitSuccess",
});

export const CauseFail = Schema.TaggedStruct("Fail", { error: ProtocolError }).annotate({
  identifier: "CauseFail",
});

export const ExitFailure = Schema.TaggedStruct("Failure", {
  cause: Schema.Array(CauseFail),
}).annotate({ identifier: "ExitFailure" });

export const SocketExit = Schema.TaggedStruct("Exit", {
  requestId: RequestId,
  exit: Schema.Union([ExitSuccess, ExitFailure]),
}).annotate({ identifier: "SocketExit" });

export const SocketPong = Schema.TaggedStruct("Pong", {}).annotate({ identifier: "SocketPong" });

/** Every frame the gateway sends. */
export const SocketServerFrame = Schema.Union([SocketChunk, SocketExit, SocketPong]).annotate({
  identifier: "SocketServerFrame",
});

export type ConnectPayload = typeof ConnectPayload.Type;

export type StatusPayload = typeof StatusPayload.Type;

export type JobUpdatePayload = typeof JobUpdatePayload.Type;

export type SocketItem = typeof SocketItem.Type;

export type SocketClientFrame = typeof SocketClientFrame.Type;

export type SocketServerFrame = typeof SocketServerFrame.Type;

export type ProtocolCode = (typeof ProtocolError.Type)["code"];

export type SocketPool = typeof SocketPool.Type;

/** The socket's schemas, for the contract's `components.schemas`. */
export const socketSchemas = Schema.Union([
  SocketClientFrame,
  SocketServerFrame,
  ConnectPayload,
  StatusPayload,
  JobUpdatePayload,
]);
