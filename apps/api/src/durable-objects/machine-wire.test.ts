// Protocol 2 (Effect RPC envelopes over the machine socket), as MachineLink handles it through the
// same rules as protocol 1.
import { PROTOCOL_VERSION } from "@kinhin-relay/machine-protocol";
import type { Json } from "@kinhin-relay/api-types";
import {
  CauseFail,
  ExitFailure,
  ExitSuccess,
  ProtocolError,
  SOCKET_PROTOCOL,
  SocketAck,
  SocketChunk,
  SocketExit,
  SocketInterrupt,
  SocketPing,
  SocketPong,
  SocketRequest,
} from "@kinhin-relay/machine-protocol/contract";
import { describe, expect, test } from "vitest";
import {
  CLOSE,
  frameFor,
  handleFrame,
  newSession,
  statusOf,
  type FrameOutcome,
  type SessionState,
} from "./machine-session.ts";

const pools = [
  { id: "mac", os: "macos", arch: "arm64", labels: ["macos"], slots: 2 },
  {
    id: "linux",
    os: "linux",
    arch: "arm64",
    labels: ["linux"],
    slots: 3,
    vm: { cpus: 4, memoryGb: 8 },
  },
];

const request = (id: string, tag: string, payload: Json = {}) =>
  JSON.stringify(SocketRequest.make({ id, tag, payload, headers: [] }));

// A frame as it goes over the socket.
const json = <Frame>(frame: Frame) => JSON.parse(JSON.stringify(frame));

const success = (requestId: string) =>
  json(SocketExit.make({ requestId, exit: ExitSuccess.make({}) }));

const failure = (
  requestId: string,
  code: "invalid_message" | "version_mismatch",
  message: string,
) =>
  json(
    SocketExit.make({
      requestId,
      exit: ExitFailure.make({
        cause: [CauseFail.make({ error: ProtocolError.make({ code, message }) })],
      }),
    }),
  );

const codeOf = (frame: { exit: { cause: { error: { code: string } }[] } }) =>
  frame.exit.cause[0]?.error.code;

const connectPayload = {
  protocol: SOCKET_PROTOCOL,
  machineId: "m1",
  client: { name: "kinhin", version: "0.3.0" },
  runnerVersion: "2.330.0",
  pools,
  capabilities: ["rotatesToken", "jobFinished", "somethingNew"],
};

const connect = request("1", "Connect", connectPayload);

function step(session: SessionState, frame: string, now = 1000): FrameOutcome {
  return handleFrame(session, frame, now);
}

function connected() {
  const outcome = step(newSession("m1", 0), connect);
  expect(outcome.close).toBeUndefined();

  return outcome.state;
}

const sent = (outcome: FrameOutcome) => (outcome.send ?? []).map((f) => JSON.parse(f));

describe("machine socket protocol 2", () => {
  test("Connect says hello: pools become the machine's places and slots", () => {
    const session = connected();

    expect(session.hello).toMatchObject({
      os: "macos",
      arch: "arm64",
      runnerVersion: "2.330.0",
      slots: 5,
      isolated: { os: "linux", arch: "arm64" },
      vm: { cpus: 4, memoryGb: 8 },
      rotatesToken: true,
      hearsWaiting: false,
    });
    expect(session.hello?.cliVersion).toBeUndefined();
    expect(session.wire).toEqual({
      protocol: 2,
      stream: "1",
      client: { name: "kinhin", version: "0.3.0" },
      capabilities: ["rotatesToken", "jobFinished"],
      hostPool: "mac",
      vmPool: "linux",
    });
    expect(statusOf(session, 1000)).toMatchObject({ online: true, slots: 5, running: 0 });
  });

  test("the kinhin-relay CLI on protocol 2 still reports its version", () => {
    const outcome = step(
      newSession("m1", 0),
      request("1", "Connect", {
        ...connectPayload,
        client: { name: "kinhin-relay", version: "0.9.0" },
      }),
    );

    expect(outcome.state.hello?.cliVersion).toBe("0.9.0");
  });

  test("Status sums the pools' running jobs and answers the request", () => {
    const outcome = step(
      connected(),
      request("2", "Status", {
        pools: [
          { id: "mac", running: 1 },
          { id: "linux", running: 2 },
        ],
        disk: { freeMb: 10, totalMb: 20 },
      }),
    );

    expect(outcome.state).toMatchObject({ state: "busy", running: 3 });
    expect(outcome.state.wire?.running).toEqual({ mac: 1, linux: 2 });
    expect(sent(outcome)).toEqual([success("2")]);
  });

  test("a declined job is a failed runner to the gateway, so the job goes elsewhere", () => {
    const outcome = step(
      connected(),
      request("3", "JobUpdate", { routeId: "r1", state: "declined", message: "disk full" }),
    );

    expect(outcome.job).toMatchObject({ routeId: "r1", state: "failed", message: "disk full" });
    expect(outcome.declined).toBe(true);
    expect(sent(outcome)).toEqual([success("3")]);
  });

  test("TokenSaved promotes the pending token", () => {
    const session = { ...connected(), pendingTokenHash: "h" };
    const outcome = step(session, request("4", "TokenSaved"));

    expect(outcome.promote).toBe("h");
  });

  test("Ping gets Pong and counts as hearing from the machine; Ack is ignored", () => {
    const ping = step(connected(), JSON.stringify(SocketPing.make({})), 5000);

    expect(sent(ping)).toEqual([json(SocketPong.make({}))]);
    expect(ping.state.lastHeardAt).toBe(5000);
    expect(step(connected(), JSON.stringify(SocketAck.make({ requestId: "1" }))).send).toBe(
      undefined,
    );
  });

  test("ignores fields it doesn't know", () => {
    const outcome = step(
      newSession("m1", 0),
      request("1", "Connect", { ...connectPayload, future: { anything: true } }),
    );

    expect(outcome.close).toBeUndefined();
  });

  test("a request it doesn't know is refused without closing", () => {
    const outcome = step(connected(), request("5", "SomethingNew"));

    expect(outcome.close).toBeUndefined();
    expect(sent(outcome)).toEqual([
      failure("5", "invalid_message", 'unknown request "SomethingNew"'),
    ]);
  });

  test("another protocol version is refused with version_mismatch", () => {
    const outcome = step(
      newSession("m1", 0),
      request("1", "Connect", { ...connectPayload, protocol: 3 }),
    );

    expect(outcome.close).toEqual({ code: CLOSE.policy, reason: "version_mismatch" });
    expect(sent(outcome)).toEqual([
      failure("1", "version_mismatch", "expected protocol version 2, got 3"),
    ]);
  });

  test("a client older than the supported minimum hears upgrade_required and is closed", () => {
    const outcome = step(
      newSession("m1", 0),
      request("1", "Connect", {
        ...connectPayload,
        client: { name: "kinhin-relay", version: "0.0.1" },
      }),
    );

    expect(outcome.close).toEqual({ code: CLOSE.upgrade, reason: "upgrade_required" });
    const [chunk, exit] = sent(outcome);
    expect(chunk.requestId).toBe("1");
    expect(chunk.values).toMatchObject([{ type: "upgrade_required", minimum: "0.1.0" }]);
    expect(exit.requestId).toBe("1");
    expect(codeOf(exit)).toBe("upgrade_required");
  });

  test("a request before Connect, or a second Connect, is refused", () => {
    expect(step(newSession("m1", 0), request("1", "Status", { pools: [] })).close?.reason).toBe(
      "invalid_message",
    );
    expect(step(connected(), connect).close?.reason).toBe("invalid_message");
  });

  test("a Connect for another machine is refused on its stream", () => {
    const outcome = step(
      newSession("m1", 0),
      request("7", "Connect", { ...connectPayload, machineId: "m2" }),
    );

    expect(outcome.close?.reason).toBe("invalid_message");
    expect(sent(outcome)).toEqual([
      failure("7", "invalid_message", "machineId doesn't match this machine's token"),
    ]);
  });

  test("interrupting the Connect stream ends the socket", () => {
    const outcome = step(
      connected(),
      JSON.stringify(SocketInterrupt.make({ requestId: "1", interruptors: [] })),
    );

    expect(outcome.close).toEqual({ code: 1000, reason: "ended" });
  });

  test("gateway messages become items on the Connect stream, with display text", () => {
    const session = connected();

    const run = frameFor(session, {
      v: PROTOCOL_VERSION,
      type: "run",
      routeId: "r1",
      jitConfig: "jit",
      isolated: true,
    });

    expect(JSON.parse(run!)).toEqual(
      json(
        SocketChunk.make({
          requestId: "1",
          values: [{ type: "run", routeId: "r1", poolId: "linux", jitConfig: "jit" }],
        }),
      ),
    );

    const paused = frameFor(session, {
      v: PROTOCOL_VERSION,
      type: "paused",
      paused: true,
      by: "Dana",
    });

    expect(JSON.parse(paused!).values[0]).toMatchObject({
      type: "paused",
      message: "Dana paused this machine. Jobs already running finish, and no new jobs start.",
    });
  });

  test("a protocol 1 CLI still gets protocol 1 messages", () => {
    const frame = frameFor(newSession("m1", 0), {
      v: PROTOCOL_VERSION,
      type: "paused",
      paused: false,
      by: null,
    });

    expect(JSON.parse(frame!)).toEqual({ v: 1, type: "paused", paused: false, by: null });
  });
});
