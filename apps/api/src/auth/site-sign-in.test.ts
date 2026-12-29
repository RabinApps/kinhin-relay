import { beforeAll, describe, expect, test, vi } from "vitest";
import { SignJWT } from "jose";
import { app } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { sha256Hex } from "../machines/machines.ts";
import * as testing from "../testing.ts";
import type { Json } from "@kinhin-relay/api-types";
import { agentIssuer } from "./agent-auth.ts";
import { verifySiteToken } from "./site-token.ts";

const SITE = "https://pro.example.com";
const CALLBACK = `${SITE}/auth/callback`;
const VERIFIER = "v".repeat(43);

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv({ env: { KINHIN_PRO_URL: SITE } });
});

const base64url = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64url");

async function challengeOf(verifier: string) {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

async function authorizePath(overrides: Record<string, string> = {}) {
  const query = new URLSearchParams({
    redirect_uri: CALLBACK,
    state: "state-1",
    code_challenge: await challengeOf(VERIFIER),
    code_challenge_method: "S256",
    ...overrides,
  });

  return `/api/auth/site/authorize?${query}`;
}

const get = (path: string, headers: Record<string, string> = {}, on = env) =>
  app.request(path, { headers }, on);

async function codeFor(cookie: string) {
  const response = await get(await authorizePath(), { cookie });
  expect(response.status, await response.clone().text()).toBe(302);

  return new URL(response.headers.get("location")!).searchParams.get("code")!;
}

// The site's server calls this, so it sends no Origin and no cookie.
function trade(body: Json, on = env) {
  return app.request(
    "/api/auth/site/token",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    on,
  );
}

const exchange = (code: string, overrides: Record<string, string> = {}) =>
  trade({ code, code_verifier: VERIFIER, redirect_uri: CALLBACK, ...overrides });

async function expectInvalidGrant(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json<{ error: string }>()).toMatchObject({ error: "invalid_grant" });
}

const access = (token: string, on = env) =>
  get("/api/access", { authorization: `Bearer ${token}` }, on);

async function signInToSite() {
  const person = await testing.signIn(env);
  const response = await exchange(await codeFor(person.cookie));
  expect(response.status, await response.clone().text()).toBe(200);
  const answer = await response.json<{ token: string; expiresAt: string }>();

  return { ...person, ...answer };
}

const dropSessions = (userId: string) =>
  env.DB.prepare("delete from session where user_id = ?").bind(userId).run();

describe("GET /api/auth/site/authorize", () => {
  test("sends someone signed in back with a code and the state", async () => {
    const { cookie } = await testing.signIn(env);
    const response = await get(await authorizePath(), { cookie });

    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(CALLBACK);
    expect(location.searchParams.get("state")).toBe("state-1");
    const code = location.searchParams.get("code")!;
    expect(code).toMatch(/^[\w-]{43}$/);

    // The code itself is never stored.
    const { results } = await env.DB.prepare("select * from verification").all();
    expect(results.length).toBeGreaterThan(0);
    expect(JSON.stringify(results)).not.toContain(code);
  });

  test("sends anyone else to sign in, then back here", async () => {
    const path = await authorizePath();
    const response = await get(path);

    expect(response.status).toBe(302);
    const login = new URL(response.headers.get("location")!, env.BETTER_AUTH_URL);
    expect(login.origin).toBe(new URL(env.BETTER_AUTH_URL).origin);
    expect(login.pathname).toBe("/login");
    const next = login.searchParams.get("redirect")!;
    expect(next).toBe(path);

    // Better Auth takes that path as where GitHub's sign-in ends.
    const started = await app.request(
      "/api/auth/sign-in/social",
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL },
        body: JSON.stringify({ provider: "github", callbackURL: next }),
      },
      env,
    );

    expect(started.status, await started.clone().text()).toBe(200);
  });

  test("gives no code to a session that ended, even with a cached cookie", async () => {
    const { cookie, user } = await testing.signIn(env);
    const cached = await get("/api/auth/get-session", { cookie });
    const jar = testing.withSetCookies(cookie, cached);
    await dropSessions(user.id);

    const response = await get(await authorizePath(), { cookie: jar });
    expect(response.headers.get("location")).toMatch(/^\/login\?/);
  });

  test.each([
    ["another site", { redirect_uri: "https://evil.example/auth/callback" }],
    ["another path on the site", { redirect_uri: `${SITE}/elsewhere` }],
    ["a query on the callback", { redirect_uri: `${CALLBACK}?next=x` }],
    ["a plain challenge", { code_challenge_method: "plain" }],
    ["a short challenge", { code_challenge: "abc" }],
    ["no state", { state: "" }],
  ])("refuses %s without redirecting", async (_, overrides) => {
    const { cookie } = await testing.signIn(env);
    const response = await get(await authorizePath(overrides), { cookie });

    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });
});

describe("POST /api/auth/site/token", () => {
  test("trades a code for a token that lasts as long as the session", async () => {
    const { token, expiresAt, user } = await signInToSite();

    const session = await env.DB.prepare("select id, expires_at from session where user_id = ?")
      .bind(user.id)
      .first<{ id: string; expires_at: number }>();

    expect(new Date(expiresAt).getTime()).toBe(session!.expires_at);
    expect(await verifySiteToken(env, SITE, token)).toEqual({
      userId: user.id,
      sessionId: session!.id,
      device: false,
    });
  });

  test("takes each code once", async () => {
    const code = await codeFor((await testing.signIn(env)).cookie);
    expect((await exchange(code)).status).toBe(200);
    await expectInvalidGrant(await exchange(code));
  });

  test("lets only one of several exchanges at once through", async () => {
    const code = await codeFor((await testing.signIn(env)).cookie);
    const responses = await Promise.all(Array.from({ length: 5 }, () => exchange(code)));

    expect(responses.map(({ status }) => status).toSorted()).toEqual([200, 400, 400, 400, 400]);
  });

  test("uses the code up on a wrong verifier", async () => {
    const code = await codeFor((await testing.signIn(env)).cookie);
    await expectInvalidGrant(await exchange(code, { code_verifier: "w".repeat(43) }));
    await expectInvalidGrant(await exchange(code));
  });

  test("refuses another redirect_uri, an unknown code and a malformed body", async () => {
    const code = await codeFor((await testing.signIn(env)).cookie);
    await expectInvalidGrant(await exchange(code, { redirect_uri: `${SITE}/elsewhere` }));
    await expectInvalidGrant(await exchange("nope"));
    await expectInvalidGrant(await trade({ code }));
    await expectInvalidGrant(await trade([]));
  });

  test("refuses a code after 60 seconds", async () => {
    const code = await codeFor((await testing.signIn(env)).cookie);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });

    try {
      await expectInvalidGrant(await exchange(code));
    } finally {
      vi.useRealTimers();
    }
  });

  test("refuses a code whose session ended", async () => {
    const { cookie, user } = await testing.signIn(env);
    const code = await codeFor(cookie);
    await dropSessions(user.id);
    await expectInvalidGrant(await exchange(code));
  });
});

describe("GET /api/access", () => {
  test("answers who a site token is for, with each workspace and role", async () => {
    const { token, user, cookie } = await signInToSite();

    const { workspace: own } = await testing.createWorkspace(
      env,
      cookie,
      "Access own",
      "access-own",
    );

    const response = await access(token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json<Json>()).toEqual({
      kind: "user",
      id: user.id,
      name: user.name,
      email: user.email,
      image: null,
      workspaces: [{ id: own.id, name: "Access own", role: "owner" }],
    });
  });

  test("ends with the Relay session", async () => {
    const { token, cookie } = await signInToSite();
    expect((await access(token)).status).toBe(200);

    const signedOut = await app.request(
      "/api/auth/sign-out",
      { method: "POST", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );

    expect(signedOut.status).toBe(200);
    expect((await access(token)).status).toBe(401);
  });

  test("refuses someone GitHub no longer vouches for", async () => {
    const { token, user } = await signInToSite();
    await env.DB.prepare("update user set installations_synced_at = null where id = ?")
      .bind(user.id)
      .run();
    // Their GitHub sign-in is still there, without a token to read their installations with.
    await env.DB.prepare(
      "update account set access_token = null, refresh_token = null where user_id = ?",
    )
      .bind(user.id)
      .run();

    expect((await access(token)).status).toBe(401);
  });

  test("answers someone without a GitHub account, unless a membership came from GitHub", async () => {
    const { token, user, cookie } = await signInToSite();
    await env.DB.prepare("update user set installations_synced_at = null where id = ?")
      .bind(user.id)
      .run();
    await env.DB.prepare("delete from account where user_id = ?").bind(user.id).run();
    expect((await access(token)).status).toBe(200);

    await testing.createWorkspace(env, cookie, "From GitHub", "from-github");
    expect((await access(token)).status).toBe(401);
  });

  test("answers a machine with only its own workspaces, as a member", async () => {
    const { user, cookie } = await testing.signIn(env);

    const { workspace: joined } = await testing.createWorkspace(
      env,
      cookie,
      "Access in",
      "access-in",
    );

    await testing.createWorkspace(env, cookie, "Access out", "access-out");
    const machine = { id: "mach_access", name: "box", token: "rrm_access" };
    const db = createDb(env.DB);
    await db.insert(schema.machine).values({
      id: machine.id,
      name: machine.name,
      userId: user.id,
      tokenHash: await sha256Hex(machine.token),
    });
    await db
      .insert(schema.machineWorkspace)
      .values({ machineId: machine.id, workspaceId: joined.id });

    const response = await access(machine.token);
    expect(response.status).toBe(200);
    expect(await response.json<Json>()).toEqual({
      kind: "machine",
      id: machine.id,
      name: machine.name,
      workspaces: [{ id: joined.id, name: "Access in", role: "member" }],
    });

    // Memberships GitHub last confirmed long ago, for an owner it can't vouch for any more.
    await env.DB.prepare("update user set installations_synced_at = 0 where id = ?")
      .bind(user.id)
      .run();
    await env.DB.prepare("delete from account where user_id = ?").bind(user.id).run();
    expect(await (await access(machine.token)).json()).toMatchObject({ workspaces: [] });

    await env.DB.prepare("update machine set revoked_at = ? where id = ?")
      .bind(Date.now(), machine.id)
      .run();
    expect((await access(machine.token)).status).toBe(401);
  });

  test("takes no cookie, session token, agent token or token signed with the raw secret", async () => {
    const { cookie, user } = await testing.signIn(env);
    expect((await get("/api/access", { cookie })).status).toBe(401);

    const row = await env.DB.prepare("select id, token from session where user_id = ?")
      .bind(user.id)
      .first<{ id: string; token: string }>();

    expect((await access(row!.token)).status).toBe(401);

    const sign = (typ: string, key: string) =>
      new SignJWT({ sid: row!.id })
        .setProtectedHeader({ alg: "HS256", typ })
        .setIssuer(agentIssuer(env))
        .setAudience(SITE)
        .setSubject(user.id)
        .setExpirationTime("1h")
        .sign(new TextEncoder().encode(key));

    expect((await access(await sign("at+jwt", env.BETTER_AUTH_SECRET))).status).toBe(401);
    expect((await access(await sign("kinhin-site+jwt", env.BETTER_AUTH_SECRET))).status).toBe(401);
  });

  test("a site token for another site is refused", async () => {
    const { token } = await signInToSite();
    expect((await access(token, { ...env, KINHIN_PRO_URL: "https://other.example" })).status).toBe(
      401,
    );
  });
});

test("a site token opens no other route", async () => {
  const { token } = await signInToSite();
  const headers = { authorization: `Bearer ${token}` };

  for (const path of ["/api/me", "/api/machines", "/api/workspaces/current", "/api/flags"]) {
    expect((await get(path, headers)).status, path).toBe(401);
  }

  const session = await get("/api/auth/get-session", headers);
  expect(await session.json<Json>()).toBeNull();
  // Nor does it sign its holder in to make more codes.
  const authorized = await get(await authorizePath(), headers);
  expect(authorized.headers.get("location")).toMatch(/^\/login\?/);
});

describe("signing in with a device code", () => {
  const post = (path: string, body: Json, headers: Record<string, string> = {}, on = env) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      on,
    );

  async function requestCode(client = "kinhin-pro") {
    const response = await post("/api/auth/device/code", { client_id: client });
    expect(response.status, await response.clone().text()).toBe(200);

    return response.json<{ device_code: string; user_code: string }>();
  }

  // Polls may come only every 5 seconds, so a test that polls twice forgets the last one.
  async function poll(deviceCode: string, client = "kinhin-pro") {
    await env.DB.prepare("update device_code set last_polled_at = null").run();

    return post("/api/auth/device/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: client,
    });
  }

  const approve = (userCode: string, cookie: string, path = "/api/access/device/approve") =>
    post(path, { userCode, name: "mac" }, { cookie, origin: env.BETTER_AUTH_URL });

  async function signInOnDevice() {
    const person = await testing.signIn(env);
    const code = await requestCode();
    expect((await approve(code.user_code, person.cookie)).status).toBe(200);
    const response = await poll(code.device_code);
    expect(response.status, await response.clone().text()).toBe(200);
    const answer = await response.clone().json<{ access_token: string; expires_in: number }>();

    return { ...person, response, token: answer.access_token, expiresIn: answer.expires_in };
  }

  test("answers a site token once approved, and never the Relay session", async () => {
    const { user, response, token, expiresIn } = await signInOnDevice();
    const claims = await verifySiteToken(env, SITE, token);
    expect(claims).toMatchObject({ userId: user.id, device: true });
    expect(expiresIn).toBeGreaterThan(24 * 3600);
    expect(await (await access(token)).json()).toMatchObject({ kind: "user", id: user.id });

    const session = await env.DB.prepare("select token from session where id = ?")
      .bind(claims!.sessionId)
      .first<{ token: string }>();

    const answered = JSON.stringify([...response.headers]) + (await response.text());
    expect(answered).not.toContain(session!.token);
    expect((await get("/api/me", { authorization: `Bearer ${token}` })).status).toBe(401);
  });

  test("waits for approval, stops on deny and works once", async () => {
    const { cookie } = await testing.signIn(env);
    const code = await requestCode();
    expect(await (await poll(code.device_code)).json()).toMatchObject({
      error: "authorization_pending",
    });
    await approve(code.user_code, cookie);
    expect((await poll(code.device_code)).status).toBe(200);
    await expectInvalidGrant(await poll(code.device_code));

    const denied = await requestCode();
    expect((await approve(denied.user_code, cookie, "/api/machines/deny")).status).toBe(200);
    expect(await (await poll(denied.device_code)).json()).toMatchObject({ error: "access_denied" });
  });

  test("keeps this sign-in and a machine's apart", async () => {
    const { cookie } = await testing.signIn(env);
    const site = await requestCode();
    const machine = await requestCode("kinhin");

    const look = (userCode: string) =>
      get(`/api/machines/device?user_code=${userCode}`, { cookie });

    expect(await (await look(site.user_code)).json()).toMatchObject({ site: true, agent: null });
    expect(await (await look(machine.user_code)).json()).toMatchObject({ site: false });

    // Neither can be approved as the other.
    expect((await approve(site.user_code, cookie, "/api/machines/approve")).status).toBe(400);
    expect((await approve(machine.user_code, cookie)).status).toBe(400);

    // Nor can an approved one be redeemed as a machine's, which answers a Relay session.
    expect((await approve(site.user_code, cookie)).status).toBe(200);
    await expectInvalidGrant(await poll(site.device_code, "kinhin"));
  });

  test("needs someone signed in to approve", async () => {
    const code = await requestCode();
    expect((await approve(code.user_code, "")).status).toBe(401);
  });

  test("signs out only what a device code signed in", async () => {
    const signOut = (token: string) =>
      post("/api/auth/site/sign-out", {}, { authorization: `Bearer ${token}` });

    const device = await signInOnDevice();
    expect((await signOut(device.token)).status).toBe(200);
    expect((await access(device.token)).status).toBe(401);
    // Their dashboard session is another one, and stays.
    expect((await get("/api/me", { cookie: device.cookie })).status).toBe(200);

    const site = await signInToSite();
    expect((await signOut(site.token)).status).toBe(401);
    expect((await access(site.token)).status).toBe(200);
  });
});

test("without KINHIN_PRO_URL none of it exists", async () => {
  const off = { ...env, KINHIN_PRO_URL: undefined };
  const { cookie } = await testing.signIn(env);

  expect((await get(await authorizePath(), { cookie }, off)).status).toBe(404);
  expect((await trade({ code: "x" }, off)).status).toBe(404);
  expect((await access("rrm_x", off)).status).toBe(404);

  const post = (path: string, body: Json) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: env.BETTER_AUTH_URL },
        body: JSON.stringify(body),
      },
      off,
    );

  expect((await post("/api/auth/device/code", { client_id: "kinhin-pro" })).status).toBe(400);
  expect((await post("/api/access/device/approve", { userCode: "ABCDEFGH" })).status).toBe(404);
  expect((await post("/api/auth/site/sign-out", {})).status).toBe(404);
});
