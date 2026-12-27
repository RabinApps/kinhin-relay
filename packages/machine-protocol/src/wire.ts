// The gateway's side of the machine socket's protocol version 2 (contract/socket.ts), as a
// translation to and from the version 1 messages of messages.ts. The gateway keeps one set of
// rules for what a machine says, so a version 2 client (Kinhin, or a newer CLI) and a version 1
// CLI are handled alike: a version 2 frame becomes the version 1 message it means, and what the
// gateway sends a version 1 machine becomes the stream item a version 2 client reads.

import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { isNewerVersion } from "./cli-version.ts";
import { SUPPORTED_CLIENTS } from "./contract/index.ts";
import {
  CAPABILITIES,
  CauseFail,
  ConnectPayload,
  ExitFailure,
  ExitSuccess,
  JobUpdatePayload,
  ProtocolError,
  SOCKET_PROTOCOL,
  SocketChunk,
  SocketClientFrame,
  SocketExit,
  SocketPong,
  StatusPayload,
  type ProtocolCode,
  type SocketItem,
} from "./contract/socket.ts";
import {
  FORGE_IDS,
  HelloMessage,
  JobMessage,
  PROTOCOL_VERSION,
  StatusMessage,
  type GatewayMessage,
  type MachineMessage,
} from "./messages.ts";

type RequestId = string | number;

/**
 * What a version 2 socket keeps about its client, in the socket's attachment (which Workers caps
 * at 2 KB, so the pools' labels aren't kept here). `stream` is the id of the `Connect` request,
 * whose stream carries everything the gateway sends.
 */
export interface Wire {
  protocol: typeof SOCKET_PROTOCOL;
  stream: RequestId;
  client: { name: string; version: string };
  // The known capabilities the client named.
  capabilities: string[];
  // The pool a job runs in on the machine's own place, and the one for its VM (the hello's
  // `isolated`), when it has one.
  hostPool: string;
  vmPool?: string;
  // Jobs running per pool, from the last Status.
  running?: Record<string, number>;
}

type Code = ProtocolCode;

/** What a version 2 frame from the client means to the gateway. */
export type ClientFrame =
  // A request, as the version 1 message it means. `answer` ends the request; Connect has none,
  // since its stream stays open. `wire` comes with Connect.
  | { kind: "message"; message: MachineMessage; answer?: string; wire?: Wire; declined?: boolean }
  | { kind: "ping" }
  // An Ack, or an Interrupt of a request that already ended.
  | { kind: "ignore" }
  // The client ended the Connect stream: it is going away.
  | { kind: "end"; answer: string }
  // A request this gateway doesn't know, from a newer client: refused without closing.
  | { kind: "unknown"; answer: string }
  // Refused, and the socket closes: `send` goes first.
  | { kind: "refused"; code: Code; error: string; send: string[] };

/** Whether a text frame is a version 2 envelope rather than a version 1 message. */
export function isWireFrame(frame: string) {
  return frame.trimStart().startsWith("{") && /"_tag"\s*:/.test(frame);
}

const decodeFrame = Schema.decodeUnknownResult(Schema.fromJsonString(SocketClientFrame));
const decodeConnect = Schema.decodeUnknownResult(ConnectPayload);
const decodeStatus = Schema.decodeUnknownResult(StatusPayload);
const decodeJobUpdate = Schema.decodeUnknownResult(JobUpdatePayload);

/** Reads a version 2 frame. `wire` is unset until the client's Connect. Never throws. */
export function readWireFrame(frame: string, wire: Wire | undefined): ClientFrame {
  return Result.match(decodeFrame(frame), {
    onFailure: (error) => refused(wire, undefined, "invalid_message", String(error)),
    onSuccess: (decoded) =>
      Match.value(decoded).pipe(
        Match.tagsExhaustive({
          Ping: (): ClientFrame => ({ kind: "ping" }),
          Ack: (): ClientFrame => ({ kind: "ignore" }),
          Interrupt: ({ requestId }): ClientFrame =>
            wire && requestId === wire.stream
              ? { kind: "end", answer: exitSuccess(wire.stream) }
              : { kind: "ignore" },
          Request: (frame) => request(wire, frame),
        }),
      ),
  });
}

// A request frame, whose payload each request's schema decodes.
interface RequestFrame {
  readonly id: RequestId;
  readonly tag: string;
  readonly payload: unknown;
}

function request(wire: Wire | undefined, frame: RequestFrame) {
  const { id, tag } = frame;

  if (!wire)
    return tag === "Connect"
      ? connect(frame)
      : refused(wire, id, "invalid_message", "send Connect first");

  switch (tag) {
    case "Connect":
      return refused(wire, id, "invalid_message", "Connect was already sent");
    case "Status":
      return status(wire, frame);
    case "JobUpdate":
      return jobUpdate(wire, frame);
    case "TokenSaved":
      return {
        kind: "message",
        message: { v: PROTOCOL_VERSION, type: "token_saved" },
        answer: exitSuccess(id),
      } satisfies ClientFrame;
    default:
      return {
        kind: "unknown",
        answer: exitFailure(id, "invalid_message", `unknown request ${JSON.stringify(tag)}`),
      } satisfies ClientFrame;
  }
}

function connect({ id, payload }: RequestFrame): ClientFrame {
  const protocol =
    payload instanceof Object && "protocol" in payload ? payload.protocol : undefined;

  if (protocol !== SOCKET_PROTOCOL)
    return refused(
      undefined,
      id,
      "version_mismatch",
      `expected protocol version ${SOCKET_PROTOCOL}, got ${JSON.stringify(protocol) ?? "none"}`,
    );
  const decoded = decodeConnect(payload);

  if (Result.isFailure(decoded))
    return refused(undefined, id, "invalid_message", String(decoded.failure));
  const request = decoded.success;
  const minimum = minimumVersion(request.client.name);

  if (minimum && isNewerVersion(minimum, request.client.version)) {
    const message = `Update ${clientTitle(request.client.name)} to ${minimum} or later to keep taking jobs. This Relay no longer supports ${request.client.version}.`;
    const item: SocketItem = { type: "upgrade_required", minimum, message };

    return {
      kind: "refused",
      code: "upgrade_required",
      error: message,
      send: [chunk(id, item), exitFailure(id, "upgrade_required", message)],
    };
  }

  const [host, ...rest] = request.pools;
  const main = host!;
  // Routing knows two places: the machine's own, and one VM per job, which may run the same OS
  // (a macOS VM on a Mac).
  const vm = rest[0];
  const capabilities = Object.values(CAPABILITIES).filter((c) => request.capabilities.includes(c));
  const slots = request.pools.reduce((sum, pool) => sum + pool.slots, 0);

  const hello = HelloMessage.safeParse({
    v: PROTOCOL_VERSION,
    type: "hello",
    machineId: request.machineId,
    os: main.os,
    arch: main.arch,
    runnerVersion: request.runnerVersion,
    cliVersion: request.client.name === "kinhin-relay" ? request.client.version : undefined,
    device: request.device,
    rotatesToken: capabilities.includes(CAPABILITIES.rotatesToken),
    hearsWaiting: capabilities.includes(CAPABILITIES.hearsWaiting),
    slots: Math.min(Math.max(slots, 1), 1_000),
    isolated: vm ? { os: vm.os, arch: vm.arch } : undefined,
    vm: (vm ?? main).vm,
    forges: FORGE_IDS.filter((forge) => capabilities.includes(CAPABILITIES[forge])),
  });

  if (!hello.success) return refused(undefined, id, "invalid_message", hello.error.message);

  const wire: Wire = {
    protocol: SOCKET_PROTOCOL,
    stream: id,
    client: { name: request.client.name, version: request.client.version },
    capabilities,
    hostPool: main.id,
  };

  if (vm) wire.vmPool = vm.id;

  return { kind: "message", message: hello.data, wire };
}

function status(wire: Wire, { id, payload }: RequestFrame): ClientFrame {
  const decoded = decodeStatus(payload);

  if (Result.isFailure(decoded))
    return refused(wire, id, "invalid_message", String(decoded.failure));
  const { pools, runnerVersion, disk } = decoded.success;
  const running = pools.reduce((sum, pool) => sum + pool.running, 0);

  const message = StatusMessage.safeParse({
    v: PROTOCOL_VERSION,
    type: "status",
    state: running > 0 ? "busy" : "idle",
    running: Math.min(running, 1_000),
    runnerVersion,
    disk,
  });

  if (!message.success) return refused(wire, id, "invalid_message", message.error.message);

  return {
    kind: "message",
    message: message.data,
    answer: exitSuccess(id),
    wire: { ...wire, running: Object.fromEntries(pools.map((p) => [p.id, p.running])) },
  };
}

function jobUpdate(wire: Wire, { id, payload }: RequestFrame): ClientFrame {
  const decoded = decodeJobUpdate(payload);

  if (Result.isFailure(decoded))
    return refused(wire, id, "invalid_message", String(decoded.failure));
  const update = decoded.success;
  const declined = update.state === "declined";

  // A declined job is handed back before its runner started: to the gateway that is a runner
  // that failed, and the job goes elsewhere.
  const message = JobMessage.safeParse({
    v: PROTOCOL_VERSION,
    type: "job",
    routeId: update.routeId,
    state: declined ? "failed" : update.state,
    message: update.message,
    usage: update.usage,
  });

  if (!message.success) return refused(wire, id, "invalid_message", message.error.message);

  return { kind: "message", message: message.data, answer: exitSuccess(id), declined };
}

/**
 * What the gateway sends a version 2 client for a version 1 message, as a `Connect` stream frame.
 * Null for one it has no item for (an `error`, which refusals send as an Exit).
 */
export function wireFrame(wire: Wire, message: GatewayMessage): string | null {
  const item = itemFor(wire, message);

  return item ? chunk(wire.stream, item) : null;
}

/** A stream frame carrying one item on the client's `Connect` stream. */
export function streamFrame(wire: Wire, item: SocketItem) {
  return chunk(wire.stream, item);
}

/** Whether the client named a capability in its Connect. */
export function hasCapability(wire: Wire | undefined, capability: keyof typeof CAPABILITIES) {
  return wire?.capabilities.includes(CAPABILITIES[capability]) ?? false;
}

/** Ends a request with a refusal, for a refusal the gateway makes outside `readWireFrame`. */
export function refusalFrame(wire: Wire, code: Code, message: string) {
  return exitFailure(wire.stream, code, message);
}

export const PONG = JSON.stringify(SocketPong.make({}));

function itemFor(wire: Wire, message: GatewayMessage): SocketItem | null {
  switch (message.type) {
    case "run": {
      const run = {
        type: "run" as const,
        routeId: message.routeId,
        poolId: message.isolated && wire.vmPool ? wire.vmPool : wire.hostPool,
        jitConfig: message.jitConfig,
      };

      return message.job ? { ...run, job: message.job } : run;
    }

    case "run_forge": {
      const run = {
        type: "run_forge" as const,
        routeId: message.routeId,
        poolId: message.isolated && wire.vmPool ? wire.vmPool : wire.hostPool,
        runner: message.runner,
      };

      return message.job ? { ...run, job: message.job } : run;
    }

    case "paused":
      return {
        type: "paused",
        paused: message.paused,
        by: message.by,
        message: pausedText(message.paused, message.by),
      };
    case "token":
      return { type: "token", token: message.token };
    case "waiting":
      return {
        type: "waiting",
        jobs: message.jobs,
        queue: message.queue ?? [],
        spilled: message.spilled ?? [],
        message: waitingText(message.jobs),
      };
    case "error":
      return null;
  }
}

function pausedText(paused: boolean, by: string | null) {
  if (paused)
    return by
      ? `${by} paused this machine. Jobs already running finish, and no new jobs start.`
      : "This machine is paused. Jobs already running finish, and no new jobs start.";

  return by
    ? `${by} resumed this machine, so it takes jobs again.`
    : "This machine takes jobs again.";
}

function waitingText(jobs: number) {
  if (jobs === 0) return "No jobs are waiting for a slot on this machine.";

  return jobs === 1
    ? "1 job is waiting for a free slot on this machine."
    : `${jobs} jobs are waiting for a free slot on this machine.`;
}

/** What a client shows when GitHub says a job it ran finished. */
export function jobFinishedText(job: string, conclusion: string) {
  switch (conclusion) {
    case "success":
      return `${job} passed.`;
    case "failure":
      return `${job} failed.`;
    case "cancelled":
      return `${job} was cancelled.`;
    case "timed_out":
      return `${job} timed out.`;
    case "skipped":
      return `${job} was skipped.`;
    default:
      return `${job} finished: ${conclusion.replaceAll("_", " ")}.`;
  }
}

const CLIENT_VERSIONS = new Map(Object.entries(SUPPORTED_CLIENTS));

function minimumVersion(client: string) {
  return CLIENT_VERSIONS.get(client)?.min;
}

function clientTitle(client: string) {
  return client === "kinhin" ? "Kinhin" : client;
}

function chunk(requestId: RequestId, item: SocketItem) {
  return JSON.stringify(SocketChunk.make({ requestId, values: [item] }));
}

function exitSuccess(requestId: RequestId) {
  return JSON.stringify(SocketExit.make({ requestId, exit: ExitSuccess.make({}) }));
}

function exitFailure(requestId: RequestId, code: Code, message: string) {
  const error = ProtocolError.make({ code, message });

  return JSON.stringify(
    SocketExit.make({
      requestId,
      exit: ExitFailure.make({ cause: [CauseFail.make({ error })] }),
    }),
  );
}

// A refusal answers the request it refuses, else the Connect stream, else (no request to answer)
// the client hears nothing before the close.
function refused(
  wire: Wire | undefined,
  id: RequestId | undefined,
  code: Code,
  error: string,
): ClientFrame {
  const answered = id ?? wire?.stream;

  return {
    kind: "refused",
    code,
    error,
    send: answered === undefined ? [] : [exitFailure(answered, code, error)],
  };
}
