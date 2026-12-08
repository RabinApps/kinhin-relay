/**
 * The HTTP half of the machine contract: what a machine client (the kinhin-relay CLI or Kinhin)
 * calls over HTTP, as Effect Schema. It describes routes the API already serves, so it is never
 * served itself: `contract.ts` turns it into the OpenAPI document clients generate code from, and
 * the API's tests check that each answer here matches what its handler returns.
 *
 * Every field a client reads is here. A client must ignore fields it doesn't know, since the API
 * adds optional fields without a new protocol version.
 */
import * as Schema from "effect/Schema";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
  OpenApi,
} from "effect/http-api";
import { MachineSettings, MachineSettingsUpdate } from "./settings.ts";
import { Sharing } from "./sharing.ts";

const Os = Schema.Literals(["linux", "macos", "windows"]);
const Arch = Schema.Literals(["x64", "arm64", "arm"]);

/** A time as GitHub and the dashboard send it: an ISO 8601 string. */
const Time = Schema.String.annotate({ format: "date-time" });

/** Milliseconds since the epoch. */
const Millis = Schema.Number;

/** Every non-2xx answer: a stable code, a message to show, and details that differ per code. */
export const ErrorBody = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
}).annotate({ identifier: "ErrorBody" });

/** The machine's live connection, from its MachineLink. */
export const MachineStatus = Schema.Struct({
  online: Schema.Boolean,
  // Null while offline.
  state: Schema.NullOr(Schema.Literals(["idle", "busy"])),
  connectedAt: Schema.NullOr(Millis),
  slots: Schema.Number,
  running: Schema.Number,
  disk: Schema.optionalKey(Schema.Struct({ freeMb: Schema.Number, totalMb: Schema.Number })),
}).annotate({ identifier: "MachineStatus" });

const Device = Schema.Struct({
  kind: Schema.String,
  model: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.String),
  chip: Schema.NullOr(Schema.String),
  cpuCores: Schema.NullOr(Schema.Number),
  memoryMb: Schema.NullOr(Schema.Number),
  osVersion: Schema.NullOr(Schema.String),
  reportedAt: Schema.NullOr(Time),
});

const MachineFields = {
  id: Schema.String,
  name: Schema.String,
  os: Schema.NullOr(Schema.String),
  arch: Schema.NullOr(Schema.String),
  // The labels a job's `machine` input is matched against.
  labels: Schema.Array(Schema.String),
  // The labels of its VM, when it also runs jobs in one.
  isolatedLabels: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.Literals(["connect", "github"]),
  routingLabel: Schema.NullOr(Schema.String),
  lastSeenAt: Schema.NullOr(Time),
  revokedAt: Schema.NullOr(Time),
  createdAt: Time,
  // Null unless paused. `by` is null when the machine paused itself.
  paused: Schema.NullOr(Schema.Struct({ at: Time, by: Schema.NullOr(Schema.String) })),
  sharing: Sharing,
  device: Schema.NullOr(Device),
  vm: Schema.NullOr(
    Schema.Struct({
      cpus: Schema.Number,
      memoryGb: Schema.NullOr(Schema.Number),
      cacheGb: Schema.NullOr(Schema.Number),
      dockerCacheGb: Schema.NullOr(Schema.Number),
    }),
  ),
  // The CLI version from its last hello, and a newer release to update to.
  cli: Schema.NullOr(
    Schema.Struct({ version: Schema.String, update: Schema.NullOr(Schema.String) }),
  ),
  macApp: Schema.NullOr(Schema.Struct({ version: Schema.String })),
  // The program that connects it, such as kinhin or kinhin-relay (the CLI), from its last connect.
  client: Schema.NullOr(Schema.Struct({ name: Schema.String, version: Schema.String })),
};

/** A machine as the API presents it. */
export const Machine = Schema.Struct(MachineFields).annotate({ identifier: "Machine" });

/** A machine with its live connection. */
export const MachineWithStatus = Schema.Struct({
  ...MachineFields,
  status: MachineStatus,
}).annotate({ identifier: "MachineWithStatus" });

const WorkspaceFields = {
  id: Schema.String,
  name: Schema.String,
  slug: Schema.String,
  // Its GitHub account's avatar URL.
  logo: Schema.NullOr(Schema.String),
};

/** One of the owner's workspaces. `joined`: they joined it through GitHub rather than own it. */
export const Workspace = Schema.Struct({ ...WorkspaceFields, joined: Schema.Boolean }).annotate({
  identifier: "Workspace",
});

/** A workspace the machine takes jobs in, with how many people are in it. */
export const MachineWorkspace = Schema.Struct({
  ...WorkspaceFields,
  memberCount: Schema.Number,
}).annotate({ identifier: "MachineWorkspace" });

const Placement = {
  // The machine's workspace with the most members; null when it's in none.
  workspace: Schema.NullOr(MachineWorkspace),
  workspaces: Schema.Array(MachineWorkspace),
};

export const ClaimBody = Schema.Struct({
  deviceCode: Schema.String,
  os: Os,
  arch: Arch,
}).annotate({ identifier: "ClaimBody" });

/** The claimed machine and its token, shown this once. */
export const ClaimAnswer = Schema.Struct({
  machine: Machine,
  ...Placement,
  token: Schema.String,
}).annotate({ identifier: "ClaimAnswer" });

/** Who a machine token belongs to. */
export const MeAnswer = Schema.Struct({
  machine: MachineWithStatus,
  ...Placement,
  enrolledBy: Schema.NullOr(
    Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String }),
  ),
}).annotate({ identifier: "MeAnswer" });

export const SharingBody = Schema.Struct({ sharing: Sharing }).annotate({
  identifier: "SharingBody",
});

/** The machine after a change to it. */
export const MachineAnswer = Schema.Struct({ machine: MachineWithStatus }).annotate({
  identifier: "MachineAnswer",
});

/** The workspaces the machine takes jobs in, and its owner's others. */
export const WorkspaceChoice = Schema.Struct({
  machine: Schema.Struct({ id: Schema.String, name: Schema.String, sharing: Sharing }),
  workspaces: Schema.Array(Workspace),
  others: Schema.Array(Workspace),
}).annotate({ identifier: "WorkspaceChoice" });

/** A job that ran (or runs) on the machine. Times are ms since the epoch. */
export const MachineJob = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  workflow: Schema.NullOr(Schema.String),
  repo: Schema.String,
  url: Schema.String,
  runId: Schema.Number,
  runAttempt: Schema.Number,
  // GitHub's conclusion, such as success or failure; null while it runs.
  conclusion: Schema.NullOr(Schema.String),
  failedStep: Schema.NullOr(Schema.String),
  queuedAt: Schema.NullOr(Millis),
  startedAt: Schema.NullOr(Millis),
  completedAt: Schema.NullOr(Millis),
}).annotate({ identifier: "MachineJob" });

export const JobResult = Schema.Literals(["succeeded", "failed", "canceled"]);

export const JobsQuery = Schema.Struct({
  limit: Schema.optionalKey(Schema.String),
  // `next` from the previous page.
  before: Schema.optionalKey(Schema.String),
  repo: Schema.optionalKey(Schema.String),
  workflow: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(JobResult),
  // Finished at or after, in ms.
  since: Schema.optionalKey(Schema.String),
});

/**
 * The machine's finished jobs, newest first. The first page also has the jobs running or waiting
 * now (`active`) and the repos and workflows to filter by.
 */
export const JobsPage = Schema.Struct({
  jobs: Schema.Array(MachineJob),
  next: Schema.NullOr(Millis),
  active: Schema.optionalKey(Schema.Array(MachineJob)),
  repos: Schema.optionalKey(Schema.Array(Schema.String)),
  workflows: Schema.optionalKey(Schema.Array(Schema.String)),
}).annotate({ identifier: "JobsPage" });

export const JobStep = Schema.Struct({
  number: Schema.Number,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Millis),
  completedAt: Schema.NullOr(Millis),
}).annotate({ identifier: "JobStep" });

/** Why a job failed: the failed step, annotations, a log excerpt and the likely cause. */
export const JobFailure = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  conclusion: Schema.String,
  runner: Schema.NullOr(Schema.String),
  runnerFailed: Schema.Boolean,
  failedStep: Schema.NullOr(Schema.String),
  annotations: Schema.Array(Schema.String),
  log: Schema.NullOr(Schema.Array(Schema.String)),
  cause: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["flaky", "lint", "test", "build", "infra", "config"]),
      confidence: Schema.Number,
      passesOnRerun: Schema.Number,
      rerun: Schema.NullOr(Schema.Literals(["passes", "fails"])),
    }),
  ),
}).annotate({ identifier: "JobFailure" });

/** One job with its steps (null when GitHub no longer has them) and, if it failed, why. */
export const JobDetail = Schema.Struct({
  job: MachineJob,
  steps: Schema.NullOr(Schema.Array(JobStep)),
  failure: Schema.NullOr(JobFailure),
}).annotate({ identifier: "JobDetail" });

export const FeedbackBody = Schema.Struct({
  message: Schema.String,
  category: Schema.optionalKey(Schema.Literals(["bug", "confusing", "feature_request", "other"])),
  // False sends it without the owner's name or email.
  contact: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "FeedbackBody" });

/** The saved report's id, and how many secrets were taken out of it. */
export const FeedbackAnswer = Schema.Struct({ id: Schema.String, redacted: Schema.Number })
  .annotate({ identifier: "FeedbackAnswer" })
  .pipe(HttpApiSchema.status(201));

/** RFC 8628's device authorization request. `client_id` is `kinhin` or `kinhin-relay-cli`. */
export const DeviceCodeBody = Schema.Struct({
  client_id: Schema.Literals(["kinhin", "kinhin-relay-cli"]),
  scope: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DeviceCodeBody" });

export const DeviceCodeAnswer = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  // Open this one: it carries the code. Add `&name=<hostname>` to suggest the machine's name.
  verification_uri_complete: Schema.String,
  expires_in: Schema.Number,
  // Seconds to wait between polls.
  interval: Schema.Number,
}).annotate({ identifier: "DeviceCodeAnswer" });

export const DeviceTokenBody = Schema.Struct({
  grant_type: Schema.Literal("urn:ietf:params:oauth:grant-type:device_code"),
  device_code: Schema.String,
  client_id: Schema.Literals(["kinhin", "kinhin-relay-cli"]),
}).annotate({ identifier: "DeviceTokenBody" });

/**
 * A short-lived session for the claim call, once someone approved the code. Until then the API
 * answers 400 with RFC 8628's `{ error: "authorization_pending" }` (keep polling), `slow_down`
 * (wait longer), `access_denied` or `expired_token`.
 */
export const DeviceTokenAnswer = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
  expires_in: Schema.Number,
}).annotate({ identifier: "DeviceTokenAnswer" });

/** The machine token, sent as `Authorization: Bearer <token>`. */
export class MachineToken extends HttpApiMiddleware.Service<MachineToken>()("MachineToken", {
  security: { machineToken: HttpApiSecurity.bearer },
}) {}

/** The short-lived session from the device flow, used once to claim the machine. */
export class DeviceSession extends HttpApiMiddleware.Service<DeviceSession>()("DeviceSession", {
  security: { deviceSession: HttpApiSecurity.bearer },
}) {}

/** Signing a machine in: RFC 8628's device flow, then claiming the approved machine. */
export class SignInGroup extends HttpApiGroup.make("signIn")
  .add(
    HttpApiEndpoint.post("deviceCode", "/api/auth/device/code", {
      payload: DeviceCodeBody,
      success: DeviceCodeAnswer,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.post("deviceToken", "/api/auth/device/token", {
      payload: DeviceTokenBody,
      success: DeviceTokenAnswer,
      error: Schema.Struct({
        error: Schema.String,
        error_description: Schema.optionalKey(Schema.String),
      }),
    }),
  )
  .add(
    HttpApiEndpoint.post("claim", "/api/machines/claim", {
      payload: ClaimBody,
      success: ClaimAnswer,
      error: ErrorBody,
    }).middleware(DeviceSession),
  ) {}

const JobIdParams = Schema.Struct({ jobId: Schema.String });
const WorkspaceParams = Schema.Struct({ workspaceId: Schema.String });

/** What a signed-in machine reads and changes about itself. */
export class MachineGroup extends HttpApiGroup.make("machine")
  .add(
    // The machine socket. 401 means sign in again; a plain GET without the upgrade answers 426,
    // which tells a client its token is fine. After the upgrade the socket speaks the machine
    // protocol (the Socket* schemas).
    HttpApiEndpoint.get("connect", "/api/machines/connect", {
      success: HttpApiSchema.Empty(101).annotate({
        description:
          "Switching to the machine socket. Protocol 2 clients send SocketClientFrame text frames and read SocketServerFrame ones; the first request is Connect (ConnectPayload).",
      }),
      error: ErrorBody,
    }),
  )
  .add(HttpApiEndpoint.get("me", "/api/machines/me", { success: MeAnswer, error: ErrorBody }))
  .add(
    HttpApiEndpoint.put("setSharing", "/api/machines/me/sharing", {
      payload: SharingBody,
      success: MachineAnswer,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.post("pause", "/api/machines/me/pause", {
      success: MachineAnswer,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.post("resume", "/api/machines/me/resume", {
      success: MachineAnswer,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.get("workspaces", "/api/machines/me/workspaces", {
      success: WorkspaceChoice,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.put("addWorkspace", "/api/machines/me/workspaces/:workspaceId", {
      params: WorkspaceParams,
      success: WorkspaceChoice,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeWorkspace", "/api/machines/me/workspaces/:workspaceId", {
      params: WorkspaceParams,
      success: WorkspaceChoice,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.get("jobs", "/api/machines/me/jobs", {
      query: JobsQuery,
      success: JobsPage,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.get("job", "/api/machines/me/jobs/:jobId", {
      params: JobIdParams,
      success: JobDetail,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.get("jobFailure", "/api/machines/me/jobs/:jobId/failure", {
      params: JobIdParams,
      success: JobFailure,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.get("settings", "/api/machines/me/settings", {
      success: MachineSettings,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.put("updateSettings", "/api/machines/me/settings", {
      payload: MachineSettingsUpdate,
      success: MachineSettings,
      error: ErrorBody,
    }),
  )
  .add(
    HttpApiEndpoint.post("feedback", "/api/machines/me/feedback", {
      payload: FeedbackBody,
      success: FeedbackAnswer,
      error: ErrorBody,
    }),
  )
  .middleware(MachineToken) {}

/** The machine contract's HTTP routes, for its OpenAPI document. */
export class MachineHttpApi extends HttpApi.make("kinhin-relay-machine")
  .add(SignInGroup)
  .add(MachineGroup)
  .annotate(OpenApi.Title, "Kinhin Relay machine API")
  .annotate(
    OpenApi.Description,
    "What a machine client calls: sign-in, the machine's own settings and jobs, and the machine socket at /api/machines/connect.",
  ) {}
