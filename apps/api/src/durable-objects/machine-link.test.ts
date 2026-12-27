import { beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionState } from "./machine-session.ts";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { Route } from "../routing/routing.ts";
import { createTestEnv, stub, holdInstallationToken } from "../testing.ts";
import { memoryState } from "../testing-durable-object.ts";

// The installation these tests act for has a token, as the App would mint.
beforeEach(() => holdInstallationToken(7));

// GitHub as the machine's runner sees it: tests set the answers.
const github = vi.hoisted(() => ({
  jobStatus: vi.fn(),
  runnerOnline: vi.fn(),
  deleteRunner: vi.fn(),
  mintMachineRunner: vi.fn(),
}));

// The machine events MachineLink logs to Activity.
const activity = vi.hoisted(() => ({
  record: vi.fn(async (_db: Db, _machineId: string, _event: { data: { reason?: string } }) => {}),
}));

vi.mock("../reports/activity.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reports/activity.ts")>()),
  recordMachineEvent: activity.record,
}));

vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobStatus: github.jobStatus,
}));

vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  runnerOnline: github.runnerOnline,
  deleteRunner: github.deleteRunner,
}));

vi.mock("../routing/machine-runner.ts", () => ({ mintMachineRunner: github.mintMachineRunner }));

// A connected Gitea server.
const gitea = vi.hoisted(() => ({
  createRunner: vi.fn(),
  removeRunner: vi.fn(),
  isQueued: vi.fn(),
}));

vi.mock("../forges/connections.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../forges/connections.ts")>()),
  clientOf: async (_env: Env, _db: Db, id: string) => (id === "c1" ? gitea : null),
}));

const { MachineLink } = await import("./machine-link.ts");

const runner = {
  machineId: "m1",
  installationId: 7,
  repo: "leonel/cabal",
  id: 99,
  scope: { kind: "repo", repo: "leonel/cabal" },
};

const sent = <T>(rest?: T) => ({
  workspaceId: "w1",
  jobId: 42,
  sentAt: Date.now() - 120_000,
  runner,
  checkAt: Date.now() - 1,
  ...rest,
});

describe("MachineLink: jobs that never reach their runner", () => {
  let state: ReturnType<typeof memoryState>;
  let link: InstanceType<typeof MachineLink>;
  const requeueSent = vi.fn();

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    github.jobStatus.mockReset().mockResolvedValue("queued");
    github.runnerOnline.mockReset().mockResolvedValue(false);
    github.deleteRunner.mockReset().mockResolvedValue(undefined);
    requeueSent.mockReset();

    const env = stub<Env>({
      ...(await createTestEnv()),
      ROUTER: { getByName: () => ({ requeueSent }) },
    });

    state = memoryState();
    link = new MachineLink(state.ctx, env);
  });

  test("a queued job whose runner isn't connected goes back to the Router", async () => {
    state.data.set("sent:r1", sent());
    state.data.set("hold:r1", { routeId: "r1" });
    await link.alarm();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", runner.scope, 99);
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1");
    expect([...state.data.keys()]).toEqual([]);
  });

  test("a runner still connected to GitHub keeps the job", async () => {
    github.runnerOnline.mockResolvedValue(true);
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(requeueSent).not.toHaveBeenCalled();
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, checkAt: undefined });
  });

  test("a runner the machine says is over isn't asked about", async () => {
    state.data.set("sent:r1", sent({ runnerGone: true }));
    await link.alarm();
    expect(github.runnerOnline).not.toHaveBeenCalled();
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1");
  });

  test("a job that started stays where it is", async () => {
    github.jobStatus.mockResolvedValue("in_progress");
    state.data.set("sent:r1", sent({ runnerGone: true }));
    await link.alarm();
    expect(github.deleteRunner).not.toHaveBeenCalled();
    expect(requeueSent).not.toHaveBeenCalled();
    expect(state.data.has("sent:r1")).toBe(false);
  });

  test("a runner GitHub won't remove may have just taken the job: look again later", async () => {
    github.deleteRunner.mockRejectedValue(new Error("DELETE failed with 422"));
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(requeueSent).not.toHaveBeenCalled();
    const checkAt = state.alarm();
    expect(checkAt).toBeGreaterThan(Date.now());
    expect(state.data.get("sent:r1")).toMatchObject({ checkAt });
  });

  test("a check that isn't due waits for its time", async () => {
    const checkAt = Date.now() + 30_000;
    state.data.set("sent:r1", sent({ checkAt }));
    await link.alarm();
    expect(github.jobStatus).not.toHaveBeenCalled();
    expect(state.alarm()).toBe(checkAt);
  });
});

describe("MachineLink: jobs waiting for a slot", () => {
  const socket = (hearsWaiting?: boolean) => ({
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    deserializeAttachment: () => ({
      machineId: "m1",
      connectedAt: Date.now(),
      lastHeardAt: Date.now(),
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0", slots: 2, hearsWaiting },
    }),
  });

  async function linkWith(ws: ReturnType<typeof socket>) {
    const state = memoryState({ getWebSockets: () => [ws] });

    return { state, link: new MachineLink(state.ctx, await createTestEnv()) };
  }

  const jobs = (...since: number[]) => since.map((at) => ({ repo: "acme/app", since: at }));

  const frames = (ws: ReturnType<typeof socket>) =>
    ws.send.mock.calls.map(([frame]) => JSON.parse(String(frame)));

  test("the CLI hears the total over every workspace, down to 0", async () => {
    const ws = socket(true);
    const { state, link } = await linkWith(ws);
    await link.setWaiting("w1", jobs(3, 1));
    await link.setWaiting("w2", jobs(2));
    await link.setWaiting("w1", []);
    expect(frames(ws).map((frame) => frame.jobs)).toEqual([2, 3, 1]);
    // Longest waiting first, over both workspaces.
    expect(frames(ws)[1].queue.map((queued: { since: number }) => queued.since)).toEqual([1, 2, 3]);
    expect([...state.data.keys()]).toEqual(["waiting:w2"]);
  });

  test("the CLI hears jobs that went elsewhere in the last hour", async () => {
    const ws = socket(true);
    const { state, link } = await linkWith(ws);
    const now = Date.now();
    state.data.set("spilled", [now - 2 * 60 * 60_000, now - 60_000]);
    await link.spilled(now);
    expect(frames(ws).at(-1)).toMatchObject({ jobs: 0, queue: [], spilled: [now - 60_000, now] });
    expect(state.data.get("spilled")).toEqual([now - 60_000, now]);
  });

  test("a CLI that doesn't read waiting isn't told", async () => {
    const ws = socket();
    const { link } = await linkWith(ws);
    await link.setWaiting("w1", jobs(1, 2));
    await link.spilled(Date.now());
    expect(ws.send).not.toHaveBeenCalled();
  });
});

describe("MachineLink: sockets the gateway closed", () => {
  // A socket whose machine never answers a close: it stays listed, as Cloudflare keeps it.
  function socket(lastHeardAt: number) {
    let session: SessionState = {
      machineId: "m1",
      connectedAt: lastHeardAt,
      lastHeardAt,
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0" },
    };

    return {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      deserializeAttachment: () => structuredClone(session),
      serializeAttachment: (next: SessionState) => {
        session = structuredClone(next);
      },
    };
  }

  type Socket = ReturnType<typeof socket>;

  async function linkWith(sockets: Socket[]) {
    return new MachineLink(
      memoryState({ getWebSockets: () => sockets }).ctx,
      await createTestEnv(),
    );
  }

  const reasons = () => activity.record.mock.calls.map(([, , event]) => event.data.reason);

  beforeEach(() => {
    activity.record.mockReset();
  });

  test("a silent socket is logged as stopped responding once, however often the alarm runs", async () => {
    const ws = socket(Date.now() - 120_000);
    const link = await linkWith([ws]);
    await link.alarm();
    await link.alarm();
    await link.alarm();
    expect(reasons()).toEqual(["timeout"]);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  test("a replaced socket that never answers isn't logged, while the live one keeps the alarm going", async () => {
    const old = socket(Date.now() - 120_000);
    old.serializeAttachment({ ...old.deserializeAttachment(), closedAt: Date.now() - 60_000 });
    const live = socket(Date.now());
    const link = await linkWith([old, live]);
    await link.alarm();
    await link.alarm();
    expect(reasons()).toEqual([]);
    expect(old.close).not.toHaveBeenCalled();
    expect(await link.status()).toMatchObject({ online: true });
  });

  test("the close that finally ends a socket the gateway closed isn't logged", async () => {
    const ws = socket(Date.now() - 120_000);
    const link = await linkWith([ws]);
    await link.alarm();
    await link.webSocketClose(stub<WebSocket>(ws), 1006, "");
    expect(reasons()).toEqual(["timeout"]);
  });

  test("the machine's own close is logged", async () => {
    const ws = socket(Date.now());
    const link = await linkWith([ws]);
    await link.webSocketClose(stub<WebSocket>(ws), 1000, "bye");
    expect(reasons()).toEqual(["closed"]);
  });

  test("a socket the gateway closed is offline and ignores what it still sends", async () => {
    const ws = socket(Date.now() - 60_000);
    ws.serializeAttachment({ ...ws.deserializeAttachment(), closedAt: Date.now() });
    const before = ws.deserializeAttachment();
    const link = await linkWith([ws]);
    expect(await link.status()).toMatchObject({ online: false });
    await link.webSocketMessage(
      stub<WebSocket>(ws),
      JSON.stringify({ v: 1, type: "status", state: "idle" }),
    );
    expect(ws.deserializeAttachment()).toEqual(before);
    expect(activity.record).not.toHaveBeenCalled();
  });
});

describe("MachineLink: sending a route's job to the machine", () => {
  function socket<T>(hello: T | undefined) {
    const session = { machineId: "m1", connectedAt: Date.now(), lastHeardAt: Date.now(), hello };

    return {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      deserializeAttachment: () => structuredClone(session),
      serializeAttachment: () => {},
    };
  }

  const route: Route = {
    id: "r1",
    machineId: "m1",
    machineName: "mac",
    repo: "leonel/cabal",
    repositoryId: 1,
    runId: 9,
    createdAt: Date.now(),
    state: "dispatched",
    installationId: 7,
    runAttempt: 1,
    jobId: 42,
    os: "macos",
  };

  const work = { route, workspaceId: "w1" };
  const macos = { os: "macos", arch: "arm64", runnerVersion: "2.330.0" };

  async function linkWith(sockets: ReturnType<typeof socket>[]) {
    const state = memoryState({ getWebSockets: () => sockets });

    return { state, link: new MachineLink(state.ctx, await createTestEnv()) };
  }

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    github.mintMachineRunner.mockReset().mockResolvedValue({
      jit: { encodedJitConfig: "jit", runnerId: 99 },
      scope: { kind: "repo", repo: "leonel/cabal" },
    });
  });

  test("mints a runner, sends it in a run message and keeps the route", async () => {
    const ws = socket(macos);
    const { state, link } = await linkWith([ws]);
    expect(await link.run(work)).toBe("sent");
    expect(JSON.parse(ws.send.mock.calls[0]![0])).toMatchObject({
      type: "run",
      routeId: "r1",
      jitConfig: "jit",
    });
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, runner: { id: 99 } });
  });

  test("a redelivered route for the same job isn't sent twice", async () => {
    const ws = socket(macos);
    const { link } = await linkWith([ws]);
    await link.run(work);
    expect(await link.run(work)).toBe("already_sent");
    expect(github.mintMachineRunner).toHaveBeenCalledOnce();
  });

  test("a machine with no live socket is offline", async () => {
    const { link } = await linkWith([]);
    expect(await link.run(work)).toBe("offline");
  });

  test("a machine that can't run the job where it was routed isn't sent it", async () => {
    const { state, link } = await linkWith([socket({ ...macos, os: "linux" })]);
    expect(await link.run(work)).toBe("wrong_place");
    expect(state.data.get("sent:r1")).toBeUndefined();
  });

  test("a runner that can't be minted lets a retry of the webhook try again", async () => {
    github.mintMachineRunner.mockRejectedValue(new Error("GitHub is down"));
    const { state, link } = await linkWith([socket(macos)]);
    await expect(link.run(work)).rejects.toThrow("GitHub is down");
    expect(state.data.get("sent:r1")).toBeUndefined();
  });

  test("a connected server's job goes out with that server's own runner", async () => {
    const forge = { id: "gitea" as const, connectionId: "c1" };

    const minted = {
      forge: "gitea",
      server: "https://git.example.com",
      id: "5",
      uuid: "u",
      token: "t",
      name: "mac-r1",
      label: "rr-r1",
    };

    gitea.createRunner.mockReset().mockResolvedValue(minted);
    const ws = socket({ ...macos, forges: ["gitea"] });
    const { state, link } = await linkWith([ws]);

    expect(await link.run({ ...work, route: { ...route, forge } })).toBe("sent");
    expect(gitea.createRunner).toHaveBeenCalledWith("leonel/cabal", {
      name: expect.any(String),
      label: "rr-r1",
    });
    expect(JSON.parse(ws.send.mock.calls[0]![0])).toMatchObject({
      type: "run_forge",
      routeId: "r1",
      runner: minted,
    });
    expect(github.mintMachineRunner).not.toHaveBeenCalled();

    const kept = state.data.get("sent:r1");
    expect(kept).toMatchObject({ jobId: 42, forgeRunner: { id: "5", label: "rr-r1", forge } });
    // The runner's credentials aren't kept.
    expect(JSON.stringify(kept)).not.toContain('"token"');
  });
});

describe("MachineLink: a connected server's jobs that never reach their runner", () => {
  const requeueSent = vi.fn();

  const forgeRunner = {
    machineId: "m1",
    repo: "acme/web",
    id: "5",
    label: "rr-r1",
    forge: { id: "gitea", connectionId: "c1" },
  };

  async function linkWithSent() {
    const testEnv = await createTestEnv();
    const now = Date.now();

    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (-7, -7, 'w', 'Workspace', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', -7, 'W', 'w', ?1)",
      "insert into forge_connection (id, workspace_id, forge, server_url, scope_kind, scope, token, token_hint, webhook_secret, created_at, updated_at) values ('c1', 'w1', 'gitea', 'https://git.example.com', 'repository', 'acme/web', 'x', 'x', 'x', ?1, ?1)",
      "insert into forge_ref (id, connection_id, kind, external_id, created_at) values (42, 'c1', 'job', '9:102', ?1), (43, 'c1', 'run', '9:50', ?1)",
      "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at) values (-42, -7, -1, 'acme/web', -43, 1, 'job', 'test', '[]', 'abc', 'queued', ?1, ?1, ?1)",
    ])
      await testEnv.DB.prepare(sql).bind(now).run();
    const state = memoryState();
    state.data.set("sent:r1", sent({ runner: undefined, jobId: -42, forgeRunner }));

    const env = stub<Env>({ ...testEnv, ROUTER: { getByName: () => ({ requeueSent }) } });

    return { state, link: new MachineLink(state.ctx, env) };
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    requeueSent.mockReset();
    gitea.removeRunner.mockReset().mockResolvedValue(undefined);
  });

  test("a job still queued on the server goes back to the Router, and its runner is removed", async () => {
    gitea.isQueued.mockReset().mockResolvedValue(true);
    const { state, link } = await linkWithSent();
    await link.alarm();

    expect(gitea.isQueued).toHaveBeenCalledWith({
      repo: "acme/web",
      externalId: "9:102",
      runExternalId: "9:50",
      label: "rr-r1",
    });
    expect(gitea.removeRunner).toHaveBeenCalledWith("acme/web", forgeRunner);
    expect(requeueSent).toHaveBeenCalledWith("r1", -42, "m1");
    expect(state.data.has("sent:r1")).toBe(false);
  });

  test("a job that left the queue stays", async () => {
    gitea.isQueued.mockReset().mockResolvedValue(false);
    const { link } = await linkWithSent();
    await link.alarm();

    expect(gitea.removeRunner).not.toHaveBeenCalled();
    expect(requeueSent).not.toHaveBeenCalled();
  });

  test("a runner that's done is removed from the server", async () => {
    gitea.isQueued.mockReset().mockResolvedValue(false);
    const { state, link } = await linkWithSent();
    state.data.set("sent:r1", {
      ...sent({ runner: undefined, jobId: -42, forgeRunner }),
      runnerGone: true,
    });
    await link.alarm();

    expect(gitea.removeRunner).toHaveBeenCalledWith("acme/web", forgeRunner);
    expect(requeueSent).not.toHaveBeenCalled();
    expect(state.data.has("sent:r1")).toBe(false);
  });
});
