import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { app } from "../app.ts";
import { Router } from "../durable-objects/router.ts";
import { findForgeRepo, findRepo } from "../github/repositories.ts";
import type { Route } from "../routing/routing.ts";
import { publicDns } from "../testing-forges.ts";
import * as testing from "../testing.ts";
import { memoryState } from "../testing-durable-object.ts";
import { handleForgeEventBatch, processForgeEvent, scanForges } from "./consumer.ts";
import type { ForgeMessage } from "./events.ts";
import { registerForge } from "./index.ts";
import { refsOf } from "./refs.ts";
import {
  type Forge,
  type ForgeClient,
  type ForgeEvent,
  type ForgeJob,
  ForgeProblem,
  type ForgeRepo,
  type RelayAnswer,
  type RelayRequest,
} from "./types.ts";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const SERVER = "https://git.example.com";

let env: Env;
let undo: () => void;
let queue: { message: ForgeMessage; delaySeconds?: number }[];
let sent: Route[];
let cookie: string;
let connectionId: string;
/** The fake server: its repository, waiting jobs, and what Relay answered its relay jobs. */

let repo: ForgeRepo;
let waiting: ForgeJob[];
let asked: RelayRequest;
let answers: RelayAnswer[];
let read: ForgeEvent | null;

const fake = testing.stub<Forge>({
  id: "gitea",
  name: "Gitea",
  verifyWebhook: async (headers: Headers) => headers.get("x-signature") === "good",
  readWebhook: () => read,
  client: () =>
    testing.stub<ForgeClient>({
      check: async () => ({ version: "28.0.0", scope: { kind: "repository", name: "acme/web" } }),
      addWebhook: async () => "1",
      repo: async () => repo,
      waitingJobs: async (label: string) => waiting.filter((job) => job.labels.includes(label)),
      answerRelayJob: async (
        _job: ForgeJob,
        decide: (request: RelayRequest) => Promise<RelayAnswer>,
      ) => {
        answers.push(await decide(asked));

        return "answered" as const;
      },
    }),
});

const relayJob = (changes: Partial<ForgeJob> = {}): ForgeJob => ({
  externalId: "9:101",
  runExternalId: "9:50",
  runAttempt: 1,
  repo,
  name: "relay",
  workflow: "ci.yml",
  status: "queued",
  conclusion: null,
  labels: ["kinhin-relay"],
  runnerName: null,
  headBranch: "main",
  headSha: "abc",
  createdAt: new Date().toISOString(),
  startedAt: null,
  completedAt: null,
  url: `${SERVER}/acme/web/actions/runs/50/jobs/1`,
  runUrl: `${SERVER}/acme/web/actions/runs/50`,
  ...changes,
});

const realJob = (label: string, changes: Partial<ForgeJob> = {}) =>
  relayJob({
    externalId: "9:102",
    name: "test",
    labels: [label],
    url: `${SERVER}/acme/web/actions/runs/50/jobs/2`,
    ...changes,
  });

const handle = (message: ForgeMessage) => processForgeEvent(env, message);
const job = (body: ForgeJob) => handle({ connectionId, kind: "job", job: body });
const jobRows = () => createDb(env.DB).select().from(schema.workflowJob);

/** A machine of `role`'s, connected and able to run `forges`' jobs. */
async function addMachine(workspaceId: string, role: string, forges: string[] | null = ["gitea"]) {
  const now = Date.now();

  const { userId } = (await env.DB.prepare(
    "select user_id as userId from workspace_member where workspace_id = ?1",
  )
    .bind(workspaceId)
    .first<{ userId: string }>())!;

  await env.DB.prepare("update workspace_member set role = ?1 where user_id = ?2")
    .bind(role, userId)
    .run();
  await env.DB.prepare(
    "insert into machine (id, workspace_id, user_id, name, os, arch, token_hash, source, sharing, forges, created_at, updated_at) values ('m1', ?1, ?2, 'box', 'linux', 'x64', 'hash', 'connect', 'anyone', ?3, ?4, ?4)",
  )
    .bind(workspaceId, userId, forges && JSON.stringify(forges), now)
    .run();
}

let workspaceId: string;
let flagOn: boolean;

beforeEach(async () => {
  publicDns();

  for (const level of ["info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
  repo = { externalId: "9", fullName: "acme/web", private: true, url: `${SERVER}/acme/web` };
  flagOn = true;
  queue = [];
  sent = [];
  waiting = [];
  answers = [];
  read = null;
  asked = {
    repo: "acme/web",
    runExternalId: "9:50",
    runAttempt: 1,
    workflow: "ci.yml",
    jobName: "relay",
    inputs: { machine: "self-hosted", fallback: "ubuntu-latest" },
    startedBy: "sam",
  };
  undo = registerForge(fake);

  const testEnv = await testing.createTestEnv({
    env: {
      PROVIDER_TOKEN_KEY: { get: async () => KEY },
      FLAGS: testing.stub<NonNullable<Env["FLAGS"]>>({ getBooleanValue: async () => flagOn }),
    },
  });

  const routers = new Map<string, Router>();

  env = testing.stub<Env>({
    ...testEnv,
    FORGE_EVENTS: {
      send: async (message: ForgeMessage, options?: { delaySeconds: number }) => {
        queue.push({ message, ...options });
      },
    },
    MACHINE_LINK: {
      getByName: () => ({
        status: async () => ({
          online: true,
          state: "idle",
          connectedAt: Date.now(),
          slots: 1,
          running: 0,
        }),
        reserve: async () => true,
        dropHold: async () => {},
        setWaiting: async () => {},
        spilled: async () => {},
        run: async ({ route }: { route: Route }) => {
          sent.push(route);

          return "sent";
        },
      }),
    },
    ROUTER: {
      getByName: (name: string) => {
        const router = routers.get(name) ?? new Router(memoryState().ctx, env);
        routers.set(name, router);

        return router;
      },
    },
  });

  ({ cookie } = await testing.signIn(env));
  const created = await testing.createWorkspace(env, cookie, "Acme", "acme");
  cookie = created.cookie;
  workspaceId = created.workspace.id;

  const res = await testing.call(env, "/forges/connections", cookie, {
    forge: "gitea",
    serverUrl: SERVER,
    scopeKind: "repository",
    scope: "acme/web",
    token: "a-long-enough-token",
  });

  expect(res.status).toBe(200);
  connectionId = (await res.json<{ id: string }>()).id;
});

afterEach(() => {
  vi.unstubAllGlobals();
  undo();
  vi.restoreAllMocks();
});

describe("the webhook", () => {
  const post = (id: string, signature: string) =>
    app.request(
      `/api/forges/hooks/${id}`,
      { method: "POST", body: "{}", headers: { "x-signature": signature } },
      env,
    );

  test("queues a signed job event", async () => {
    const pushed = relayJob();
    read = { kind: "job", job: pushed };

    expect((await post(connectionId, "good")).status).toBe(200);
    expect(queue).toEqual([{ message: { connectionId, kind: "job", job: pushed } }]);
  });

  test("answers a wrong signature and an unknown connection the same, and queues nothing", async () => {
    read = { kind: "job", job: relayJob() };
    const [wrong, unknown] = [await post(connectionId, "bad"), await post("nope", "good")];

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe(await wrong.text());
    expect(queue).toEqual([]);
  });
});

describe("routing a relay job", () => {
  test("sends the run to a machine: answer, then the real job, then the runner", async () => {
    await addMachine(workspaceId, "owner");
    await job(relayJob());

    const [answer] = answers;
    const label = answer && "runner" in answer ? answer.runner : "";
    expect(label).toMatch(/^rr-[0-9a-f]{12}$/);
    // A look for the real job, in case its webhook is lost.
    expect(queue.at(-1)).toMatchObject({ message: { kind: "scan", label }, delaySeconds: 30 });

    // Gitea's webhook doesn't name the workflow.
    await job(realJob(label, { workflow: null }));
    // Delivered again.
    waiting = [realJob(label)];
    await handle(queue.at(-1)!.message);

    expect(sent.map(({ id }) => `rr-${id}`)).toContain(label);
    expect(sent[0]).toMatchObject({
      machineId: "m1",
      repo: "acme/web",
      forge: { id: "gitea", connectionId },
    });

    const rows = await jobRows();
    const db = createDb(env.DB);
    expect(rows.every((row) => row.id < 0 && row.runId < 0 && row.repositoryId < 0)).toBe(true);
    expect(rows.find((row) => row.kind === "pick")).toMatchObject({
      status: "completed",
      conclusion: "success",
    });

    const real = rows.find((row) => row.kind === "job")!;
    expect(real).toMatchObject({
      name: "test",
      workflowName: "ci.yml",
      status: "queued",
      machineId: "m1",
    });
    expect((await refsOf(db, [real.id])).get(real.id)?.externalId).toBe("9:102");
  });

  test("its dashboard link opens the job on the server, for members only", async () => {
    await job(realJob("ubuntu-latest"));
    // Not Relay's: kept out of the job list.
    await job(relayJob());
    const id = -(await jobRows())[0]!.id;
    const open = (as: string) => testing.call(env, `/forges/open/${id}`, as);

    const mine = await open(cookie);
    expect(mine.status).toBe(302);
    expect(mine.headers.get("location")).toBe(relayJob().url);

    const other = await testing.signIn(env);
    expect((await open(other.cookie)).status).toBe(404);
  });

  test.each([
    ["a member's machine", "member", ["gitea"], true],
    ["a machine that can't run the forge's jobs", "owner", ["gitlab"], true],
    ["a machine with an older CLI", "owner", null, true],
    ["any machine, for a public repository", "owner", ["gitea"], false],
  ])("falls back to the server's own runners instead of %s", async (_, role, forges, isPrivate) => {
    await addMachine(workspaceId, role, forges);
    repo = { ...repo, private: isPrivate };
    await job(relayJob());

    expect(answers).toEqual([{ runner: "ubuntu-latest" }]);
  });

  test("fails the relay job with a reason when nothing can take the run", async () => {
    asked.inputs = { machine: "self-hosted" };
    await job(relayJob());

    expect(answers).toEqual([{ error: expect.stringContaining("`fallback` isn't set") }]);
    expect(await jobRows()).toMatchObject([{ status: "completed", conclusion: "failure" }]);
  });

  test("looks again when the server hands over another run's relay job", async () => {
    asked.runExternalId = "9:49";
    await job(relayJob());

    expect(answers).toHaveLength(1);
    expect(queue.map(({ message }) => message)).toContainEqual({
      connectionId,
      kind: "scan",
      label: "kinhin-relay",
    });
    // Its own answer hasn't come yet.
    expect(await jobRows()).toMatchObject([{ status: "queued" }]);
  });

  test("a scan finds a relay job whose webhook was lost", async () => {
    waiting = [relayJob()];
    await scanForges(env, createDb(env.DB));
    await handle(queue.at(-1)!.message);

    expect(answers).toEqual([{ runner: "ubuntu-latest" }]);
  });

  test("a scan finds a routed job whose webhook was lost, until it starts", async () => {
    await addMachine(workspaceId, "owner");
    await job(relayJob());
    const db = createDb(env.DB);
    const label = answers[0] && "runner" in answers[0] ? answers[0].runner : "";
    const later = Date.now() + 10 * 60_000;
    const looked = () => queue.map(({ message }) => message.kind === "scan" && message.label);

    queue = [];
    await scanForges(env, db, later);
    expect(looked()).toEqual(["kinhin-relay", label]);

    await job(realJob(label, { status: "in_progress", startedAt: new Date().toISOString() }));
    queue = [];
    await scanForges(env, db, later);
    expect(looked()).toEqual(["kinhin-relay"]);
  });

  test("nothing is answered or routed once the flag is off", async () => {
    flagOn = false;
    await job(relayJob());

    expect(answers).toEqual([]);
    expect(await jobRows()).toEqual([]);
  });

  test("a GitHub repo of the same name is never mistaken for the server's", async () => {
    await job(relayJob());
    const db = createDb(env.DB);
    expect(await findRepo(db, { workspaceId }, "acme/web")).toBeUndefined();
    expect((await findForgeRepo(db, workspaceId, "ACME/web"))?.id).toBeLessThan(0);
  });

  test("a job on a label Relay didn't make goes nowhere", async () => {
    await addMachine(workspaceId, "owner");
    await job(realJob("rr-0123456789ab"));

    expect(sent).toEqual([]);
  });
});

test("a server's problem is noted on its connection, and the message retried", async () => {
  undo();
  undo = registerForge(
    testing.stub<Forge>({
      ...fake,
      client: () =>
        testing.stub<ForgeClient>({
          waitingJobs: async () => {
            throw new ForgeProblem("The token was refused.");
          },
        }),
    }),
  );
  const retry = vi.fn();
  const ack = vi.fn();
  const body: ForgeMessage = { connectionId, kind: "scan", label: "kinhin-relay" };

  await handleForgeEventBatch(
    testing.stub<MessageBatch<ForgeMessage>>({ messages: [{ body, attempts: 1, retry, ack }] }),
    env,
  );

  expect(retry).toHaveBeenCalledOnce();
  expect(ack).not.toHaveBeenCalled();
  expect(await createDb(env.DB).select().from(schema.forgeConnection)).toMatchObject([
    { lastError: "The token was refused." },
  ]);
});
