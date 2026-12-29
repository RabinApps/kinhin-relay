import type { ForgeConnection, NewForgeConnection } from "@kinhin-relay/api-types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { publicDns } from "../testing-forges.ts";
import * as testing from "../testing.ts";
import { clientOf, noteConnection, openConnection } from "./connections.ts";
import { registerForge } from "./index.ts";
import { localId } from "./refs.ts";
import { type Forge, type ForgeClient, ForgeProblem, type OpenConnection } from "./types.ts";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const TOKEN = "glpat-very-secret-token-9Zx4";

/** Every flag at `on`. */
const flags = (on: boolean) =>
  testing.stub<NonNullable<Env["FLAGS"]>>({ getBooleanValue: async () => on });

let env: Env;
let undo: () => void;
let logged: string[];
/** What the fake server holds and was asked. */

let hooks: Map<string, { url: string; secret: string }>;
let opened: OpenConnection[];
/** Overrides of the fake server's answers. */

let answers: Partial<ForgeClient>;

const fake = testing.stub<Forge>({
  id: "gitea",
  name: "Gitea",
  client: (connection: OpenConnection) => {
    opened.push(connection);

    return testing.stub<ForgeClient>({
      check: async () => ({ version: "28.5.0", scope: connection.scope }),
      addWebhook: async (url: string, secret: string) => {
        const id = String(hooks.size + 1);
        hooks.set(id, { url, secret });

        return id;
      },
      removeWebhook: async (id: string) => {
        hooks.delete(id);
      },
      ...answers,
    });
  },
});

beforeEach(async () => {
  publicDns();
  env = await testing.createTestEnv({
    env: { PROVIDER_TOKEN_KEY: { get: async () => KEY }, FLAGS: flags(true) },
  });
  hooks = new Map();
  opened = [];
  answers = {};
  logged = [];
  undo = registerForge(fake);

  for (const level of ["debug", "info", "log", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(args.map((arg) => JSON.stringify(arg)).join(" "));
    });
});

afterEach(() => {
  vi.unstubAllGlobals();
  undo();
  vi.restoreAllMocks();
});

async function owner() {
  const { cookie } = await testing.signIn(env);

  return testing.createWorkspace(env, cookie, "Acme", `acme-${crypto.randomUUID().slice(0, 8)}`);
}

const input: NewForgeConnection = {
  forge: "gitea",
  serverUrl: "https://git.example.com/",
  scopeKind: "organization",
  scope: "acme",
  token: TOKEN,
};

const PATH = "/forges/connections";

const connect = (cookie: string, body: Partial<NewForgeConnection> = {}) =>
  testing.call(env, PATH, cookie, { ...input, ...body });

async function connected(cookie: string, body: Partial<NewForgeConnection> = {}) {
  const res = await connect(cookie, body);
  expect(res.status).toBe(200);

  return res.json<ForgeConnection>();
}

const list = async (cookie: string) =>
  (await (await testing.call(env, PATH, cookie)).json<{ connections: ForgeConnection[] }>())
    .connections;

const errorOf = async (res: Response) =>
  (await res.json<{ error: { code: string; message: string } }>()).error;

const rows = () => createDb(env.DB).select().from(schema.forgeConnection);

describe("connecting a server", () => {
  test("refuses a name that leads to a private address, before the token goes anywhere", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ Status: 0, Answer: [{ type: 1, data: "10.0.0.5" }] }),
    );

    const res = await connect((await owner()).cookie);
    expect(await errorOf(res)).toMatchObject({
      code: "FORGE_REFUSED",
      message: expect.stringContaining("private address"),
    });
    expect(opened).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  test("checks it, adds the webhook and lists it without its secrets", async () => {
    const { cookie, workspace } = await owner();
    const connection = await connected(cookie);

    expect(connection).toMatchObject({
      forge: "gitea",
      serverUrl: "https://git.example.com",
      scope: { kind: "organization", name: "acme" },
      version: "28.5.0",
      tokenHint: "9Zx4",
      webhook: true,
      lastError: null,
    });
    expect(await list(cookie)).toEqual([connection]);

    const [hook] = hooks.values();
    expect(hook?.url).toBe(`https://relay.example.com/api/forges/hooks/${connection.id}`);
    expect(hook?.secret).toMatch(/^[0-9a-f]{64}$/);

    const open = await openConnection(env, createDb(env.DB), connection.id);
    expect(open?.connection).toEqual({
      id: connection.id,
      workspaceId: workspace.id,
      forge: "gitea",
      serverUrl: "https://git.example.com",
      scope: { kind: "organization", name: "acme" },
      token: TOKEN,
    });
    expect(open?.webhookSecret).toBe(hook?.secret);
  });

  test("a member sees connections and can't change them", async () => {
    const { cookie, workspace } = await owner();
    const { id } = await connected(cookie);
    const member = (await testing.joinWorkspace(env, workspace.id, "member")).cookie;
    const admin = (await testing.joinWorkspace(env, workspace.id, "admin")).cookie;

    expect(await list(member)).toHaveLength(1);

    for (const res of [
      await connect(member, { scope: "other" }),
      await testing.call(env, `${PATH}/${id}/check`, member, {}),
      await testing.call(env, `${PATH}/${id}/token`, member, { token: TOKEN }, "PUT"),
      await testing.call(env, `${PATH}/${id}`, member, undefined, "DELETE"),
    ])
      expect(res.status).toBe(403);

    expect(hooks.size).toBe(1);
    expect((await connect(admin, { scope: "other" })).status).toBe(200);
  });

  test("another workspace's connection isn't there", async () => {
    const { id } = await connected((await owner()).cookie);
    const other = (await owner()).cookie;

    expect(await list(other)).toEqual([]);

    for (const res of [
      await testing.call(env, `${PATH}/${id}/check`, other, {}),
      await testing.call(env, `${PATH}/${id}/token`, other, { token: TOKEN }, "PUT"),
      await testing.call(env, `${PATH}/${id}`, other, undefined, "DELETE"),
    ])
      expect((await errorOf(res)).code).toBe("FORGE_NOT_CONNECTED");

    expect(await rows()).toHaveLength(1);
  });

  test("every route but disconnecting is missing while the flag is off", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);
    env.FLAGS = flags(false);

    for (const res of [
      await testing.call(env, PATH, cookie),
      await connect(cookie),
      await testing.call(env, `${PATH}/${id}/check`, cookie, {}),
      await testing.call(env, `${PATH}/${id}/token`, cookie, { token: TOKEN }, "PUT"),
    ])
      expect(await errorOf(res)).toMatchObject({ code: "NOT_FOUND" });

    // Disconnecting still works, so nobody is left with a server they can't take off.
    const gone = await testing.call(env, `${PATH}/${id}`, cookie, undefined, "DELETE");
    expect(gone.status).toBe(200);
    expect(await rows()).toEqual([]);
  });

  test("refuses private addresses unless the deploy allows them", async () => {
    const { cookie } = await owner();

    for (const serverUrl of ["https://10.0.0.5", "https://gitea.internal", "http://localhost:3000"])
      expect((await errorOf(await connect(cookie, { serverUrl }))).code).toBe("FORGE_REFUSED");

    // The server was never called.
    expect(opened).toEqual([]);

    env.KINHIN_RELAY_PRIVATE_FORGES = "true";
    expect((await connected(cookie, { serverUrl: "http://localhost:3000" })).serverUrl).toBe(
      "http://localhost:3000",
    );
  });

  test("a repository needs its owner, and a server has no scope", async () => {
    const { cookie } = await owner();

    expect(
      await errorOf(await connect(cookie, { scopeKind: "repository", scope: "web" })),
    ).toMatchObject({ code: "FORGE_REFUSED", message: expect.stringContaining("owner/name") });

    expect(
      (await connected(cookie, { scopeKind: "repository", scope: "/acme/web/" })).scope,
    ).toEqual({ kind: "repository", name: "acme/web" });
    expect((await connected(cookie, { scopeKind: "server", scope: "left over" })).scope).toEqual({
      kind: "server",
      name: "",
    });
  });

  test("refuses the same server and scope twice in a workspace", async () => {
    const { cookie } = await owner();
    // The server spells the scope, so another case of it is the same one.
    answers.check = async () => ({
      version: "28.5.0",
      scope: { kind: "organization", name: "acme" },
    });
    await connected(cookie);

    expect((await errorOf(await connect(cookie, { scope: "ACME" }))).code).toBe(
      "FORGE_ALREADY_CONNECTED",
    );
    expect(hooks.size).toBe(1);
    // Another workspace may connect it too.
    await connected((await owner()).cookie);
  });

  test("shows a problem the person can fix, and nothing of any other failure", async () => {
    const { cookie } = await owner();
    answers.check = async () => {
      throw new ForgeProblem("The token needs write access to repositories.");
    };

    expect(await errorOf(await connect(cookie))).toEqual({
      code: "FORGE_REFUSED",
      message: "The token needs write access to repositories.",
    });

    answers.check = async () => {
      throw new Error("500: <html>an internal page</html>");
    };

    const res = await connect(cookie);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("internal page");
    expect(await rows()).toEqual([]);
  });

  test("a webhook that can't be added leaves nothing behind", async () => {
    const { cookie } = await owner();
    answers.addWebhook = async () => {
      throw new ForgeProblem("The server doesn't allow webhooks to this address.");
    };

    expect((await errorOf(await connect(cookie))).message).toBe(
      "The server doesn't allow webhooks to this address.",
    );
    expect(await rows()).toEqual([]);
    // It never counted as connected, so Activity has nothing to say.
    const events = await createDb(env.DB).select().from(schema.activityEvent);
    expect(events).toEqual([]);
  });
});

describe("the token and the webhook secret", () => {
  test("are sealed, and open only in their own row and column", async () => {
    const { cookie } = await owner();
    const first = await connected(cookie);
    const second = await connected(cookie, { scope: "other" });
    const db = createDb(env.DB);
    const [a, b] = await rows();

    expect(a?.token).toMatch(/^v1\./);
    expect(JSON.stringify([a, b])).not.toContain(TOKEN);

    for (const { secret } of hooks.values()) expect(JSON.stringify([a, b])).not.toContain(secret);

    await env.DB.prepare(
      "update forge_connection set token = (select token from forge_connection where id = ?) where id = ?",
    )
      .bind(first.id, second.id)
      .run();
    await expect(openConnection(env, db, second.id)).rejects.toThrow();

    await env.DB.prepare("update forge_connection set webhook_secret = token where id = ?")
      .bind(first.id)
      .run();
    await expect(openConnection(env, db, first.id)).rejects.toThrow();
  });

  test("never reach a response or the logs, even when a failure quotes them", async () => {
    const { cookie } = await owner();
    const bodies: string[] = [];

    const read = async (res: Response) => {
      const text = await res.text();
      bodies.push(text);

      return text;
    };

    const { id }: ForgeConnection = JSON.parse(await read(await connect(cookie)));
    const secret = hooks.get("1")!.secret;
    const secrets = [TOKEN, secret];

    for (const failure of [
      new Error(`401 for ${TOKEN} and ${secret}`),
      new ForgeProblem(`The token ${TOKEN} is wrong, and so is ${secret}.`),
    ]) {
      answers.check = async () => {
        throw failure;
      };

      await read(await testing.call(env, `${PATH}/${id}/check`, cookie, {}));
      await read(await testing.call(env, `${PATH}/${id}/token`, cookie, { token: TOKEN }, "PUT"));
    }

    // A connection that never gets saved has a webhook secret of its own.
    answers = {
      addWebhook: async (_url, unsaved) => {
        secrets.push(unsaved);
        throw new ForgeProblem(`Can't add a webhook with ${TOKEN} and ${unsaved}.`);
      },
    };
    await read(await connect(cookie, { scope: "other" }));

    await read(await testing.call(env, PATH, cookie));
    await read(await testing.call(env, "/activity", cookie));
    answers.removeWebhook = async () => {
      throw new Error(`no route with ${TOKEN}`);
    };

    await read(await testing.call(env, `${PATH}/${id}`, cookie, undefined, "DELETE"));

    // The failures were logged, so the check below reads something.
    expect(logged.join("\n")).toContain("forge.call_failed");

    expect(secrets).toHaveLength(3);

    for (const text of [...bodies, ...logged])
      for (const value of secrets) expect(text).not.toContain(value);
  });
});

describe("checking and replacing the token", () => {
  test("notes why a check failed, and clears it once one passes", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);
    const check = () => testing.call(env, `${PATH}/${id}/check`, cookie, {});
    answers.check = async () => {
      throw new ForgeProblem("The token expired.");
    };

    expect(await (await check()).json()).toMatchObject({
      ok: false,
      connection: { lastError: "The token expired." },
    });

    answers.check = async () => ({
      version: "29.0.0",
      scope: { kind: "organization", name: "acme" },
    });
    expect(await (await check()).json()).toMatchObject({
      ok: true,
      connection: { lastError: null, version: "29.0.0" },
    });
    expect(hooks.size).toBe(1);
  });

  test("adds the webhook when the connection has none", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);
    hooks.clear();
    await env.DB.prepare("update forge_connection set webhook_id = null").run();
    expect((await list(cookie))[0]?.webhook).toBe(false);

    expect(await (await testing.call(env, `${PATH}/${id}/check`, cookie, {})).json()).toMatchObject(
      { ok: true, connection: { webhook: true } },
    );
    expect(hooks.size).toBe(1);
  });

  test("keeps the old token when the new one doesn't work", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);

    const replace = (token: string) =>
      testing.call(env, `${PATH}/${id}/token`, cookie, { token }, "PUT");

    const token = async () => (await openConnection(env, createDb(env.DB), id))?.connection.token;

    answers.check = async () => {
      throw new ForgeProblem("The server doesn't know that token.");
    };

    expect((await errorOf(await replace("a-wrong-token"))).code).toBe("FORGE_REFUSED");
    expect(await token()).toBe(TOKEN);

    answers = {};
    expect(await (await replace("a-new-token-7777")).json()).toMatchObject({ tokenHint: "7777" });
    expect(await token()).toBe("a-new-token-7777");
  });
});

describe("noteConnection", () => {
  test("writes an error on change, and an event at most once a minute", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);
    const db = createDb(env.DB);
    const at = new Date("2026-12-27T12:00:00Z");
    const later = (seconds: number) => new Date(at.getTime() + seconds * 1000);

    await noteConnection(db, id, { eventAt: at, error: "Down." });
    await noteConnection(db, id, { eventAt: later(59) });
    expect((await list(cookie))[0]).toMatchObject({
      lastEventAt: at.toISOString(),
      lastError: "Down.",
    });

    await noteConnection(db, id, { eventAt: later(60), error: null });
    expect((await list(cookie))[0]).toMatchObject({
      lastEventAt: later(60).toISOString(),
      lastError: null,
    });

    // The same error again leaves the row as it was.
    const before = await rows();
    await noteConnection(db, id, { error: null });
    expect(await rows()).toEqual(before);
  });
});

describe("disconnecting", () => {
  test("removes the webhook and the row, and says so in Activity", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);
    const res = await testing.call(env, `${PATH}/${id}`, cookie, undefined, "DELETE");

    expect(await res.json()).toEqual({ webhookRemoved: true });
    expect(hooks.size).toBe(0);
    expect(await list(cookie)).toEqual([]);
    expect(await clientOf(env, createDb(env.DB), id)).toBeNull();

    const { items } = await (
      await testing.call(env, "/activity", cookie)
    ).json<{ items: { type: string; data: object }[] }>();

    const data = { via: "dashboard", forge: "gitea", server: "git.example.com", scope: "acme" };
    expect(items.map(({ type, data }) => ({ type, data }))).toEqual([
      { type: "settings.forge_connection", data: { ...data, change: "disconnected" } },
      { type: "settings.forge_connection", data: { ...data, change: "connected" } },
    ]);
  });

  test("still disconnects when the server is gone, and says the webhook may remain", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);
    answers.removeWebhook = async () => {
      throw new TypeError("fetch failed");
    };

    const res = await testing.call(env, `${PATH}/${id}`, cookie, undefined, "DELETE");

    expect(await res.json()).toEqual({ webhookRemoved: false });
    expect(await list(cookie)).toEqual([]);
  });

  test("gives up on a server that never answers", async () => {
    const { cookie } = await owner();
    const { id } = await connected(cookie);
    let asked = () => {};

    const waiting = new Promise<void>((resolve) => {
      asked = resolve;
    });

    answers.removeWebhook = () => {
      asked();

      return new Promise(() => {});
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      const res = testing.call(env, `${PATH}/${id}`, cookie, undefined, "DELETE");
      await waiting;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await (await res).json()).toEqual({ webhookRemoved: false });
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps the finished jobs, and the pages that list them still work", async () => {
    const { cookie, workspace } = await owner();
    const { id } = await connected(cookie);
    const db = createDb(env.DB);
    const { installationId } = workspace;

    const ref = (kind: "repository" | "run" | "job", externalId: string) =>
      localId(db, { connectionId: id, kind, externalId, url: null });

    const [repositoryId, runId, jobId] = await Promise.all([
      ref("repository", "1"),
      ref("run", "1/1"),
      ref("job", "1/1"),
    ]);

    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    await db.insert(schema.githubRepository).values({
      id: repositoryId,
      installationId,
      connectionId: id,
      fullName: "acme/web",
      private: true,
      githubStateAt: at(10),
    });
    await db.insert(schema.jobTiming).values({
      id: jobId,
      installationId,
      repositoryId,
      repositoryFullName: "acme/web",
      runId,
      runAttempt: 1,
      workflowName: "CI",
      name: "test",
      labels: ["ubuntu-latest"],
      conclusion: "failure",
      runnerName: "runner",
      runnerGroupName: null,
      queuedAt: at(9),
      startedAt: at(8),
      completedAt: at(5),
    });

    await testing.call(env, `${PATH}/${id}`, cookie, undefined, "DELETE");
    expect(await db.select().from(schema.forgeRef)).toEqual([]);
    expect(await db.select().from(schema.githubRepository)).toEqual([]);

    for (const path of [
      "/runs/jobs",
      "/usage",
      "/job-times",
      `/runs/${repositoryId}/${runId}/1/jobs`,
    ]) {
      const res = await testing.call(env, path, cookie);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain(path === "/usage" ? "acme/web" : "test");
    }

    for (const path of [
      "/runs",
      "/runs/live",
      "/runs/filters",
      "/activity",
      "/signals",
      "/providers",
      "/usage/breakdown?by=repository",
      "/usage/flow",
      "/usage/pull-requests",
      `/runs/jobs/${jobId}/steps`,
    ])
      expect((await testing.call(env, path, cookie)).status, path).toBe(200);

    // Its log isn't on GitHub, so nothing asks GitHub for it.
    expect((await testing.call(env, `/runs/jobs/${jobId}/failure`, cookie)).status).toBe(404);

    // A later connection's repository gets a number of its own.
    const again = await connected(cookie);
    expect(
      await localId(db, { connectionId: again.id, kind: "repository", externalId: "1", url: null }),
    ).toBeLessThan(Math.min(repositoryId, runId, jobId));
  });
});
