import { eq, like } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { app } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorCode, forgesEnv, type SentEmail } from "../testing-forges.ts";
import * as testing from "../testing.ts";
import { createAuth } from "./auth.ts";

let env: Env;
let sent: SentEmail[];

beforeEach(async () => {
  jar = "a=b";
  // The host requests arrive on, so GitHub's callback finishes here rather than on a preview.
  ({ env, sent } = await forgesEnv({ BETTER_AUTH_URL: "http://localhost" }));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The browser's cookies. A code only works in the browser that asked for it.
let jar = "a=b";

const askForCode = async (email: string, on = env, body: Record<string, string> = {}) => {
  const response = await testing.call(on, "/auth/email-otp/send-verification-otp", jar, {
    email,
    type: "sign-in",
    ...body,
  });

  jar = testing.withSetCookies(jar, response);

  return response;
};

const useCode = (
  email: string,
  otp: string,
  on = env,
  body: Record<string, string> = {},
  cookie = jar,
) => testing.call(on, "/auth/sign-in/email-otp", cookie, { email, otp, ...body });

const codes = () => sent.flatMap(({ subject }) => /^(\d{6}) is your/.exec(subject)?.[1] ?? []);

async function codeFor(email: string) {
  expect((await askForCode(email)).status).toBe(200);
  const code = codes().at(-1);
  expect(code).toBeDefined();

  return code!;
}

const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

const userWith = async (email: string) => {
  const [user] = await createDb(env.DB)
    .select()
    .from(schema.user)
    .where(eq(schema.user.email, email));

  return user;
};

async function sessionUser(response: Response) {
  const cookie = testing.withSetCookies("a=b", response);
  const auth = createAuth(env);

  return (await auth.api.getSession({ headers: new Headers({ cookie }) }))?.user;
}

async function githubUser(email: string, emailVerified: boolean, githubId: number) {
  const { internalAdapter } = await createAuth(env).$context;

  const user = await internalAdapter.createUser(
    { name: "Octo", email, emailVerified },
    { method: "admin" },
  );

  await internalAdapter.createAccount({
    userId: user.id,
    providerId: "github",
    accountId: String(githubId),
    accessToken: "gho_test",
  });

  return user;
}

// Signs in with GitHub as an account with this address, verified there or not.
async function signInWithGitHub(email: string, verified: boolean, githubId: number) {
  const started = await testing.call(env, "/auth/sign-in/social", "", {
    provider: "github",
    callbackURL: "/runners",
  });

  const { url } = await started.json<{ url: string }>();
  const state = new URL(url).searchParams.get("state")!;
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { href } = new URL(input instanceof Request ? input.url : String(input));

    if (href === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "gho_new", token_type: "bearer", scope: "" });

    if (href === "https://api.github.com/user")
      return Response.json({ id: githubId, login: "octo", name: "Octo", email, avatar_url: "" });

    if (href === "https://api.github.com/user/emails")
      return Response.json([{ email, primary: true, verified, visibility: "public" }]);

    if (href.startsWith("https://api.github.com/user/installations"))
      return Response.json({ total_count: 0, installations: [] });

    return real(input, init);
  });

  return app.request(
    `/api/auth/callback/github?code=abc&state=${encodeURIComponent(state)}`,
    { headers: { cookie: testing.withSetCookies("a=b", started) } },
    env,
  );
}

describe("a code", () => {
  test("signs up someone new, verified and named after their address", async () => {
    const code = await codeFor("Ada@Example.com");
    expect(sent.at(-1)?.to).toBe("ada@example.com");
    const response = await useCode("ada@example.com", code);
    expect(response.status).toBe(200);
    expect(await sessionUser(response)).toMatchObject({ email: "ada@example.com", name: "ada" });
    expect(await userWith("ada@example.com")).toMatchObject({ emailVerified: true });
  });

  test("works once", async () => {
    const code = await codeFor("ada@example.com");
    expect((await useCode("ada@example.com", code)).status).toBe(200);
    expect((await useCode("ada@example.com", code)).status).toBe(400);
  });

  test("stops working after three wrong tries", async () => {
    const code = await codeFor("ada@example.com");

    for (let i = 0; i < 3; i += 1)
      expect((await useCode("ada@example.com", wrong(code))).status).toBe(400);

    expect((await useCode("ada@example.com", code)).status).toBe(403);
    expect(await userWith("ada@example.com")).toBeUndefined();
  });

  test("guesses sent at once get no extra tries", async () => {
    const code = await codeFor("ada@example.com");
    await Promise.all(Array.from({ length: 12 }, () => useCode("ada@example.com", wrong(code))));

    const [row] = await createDb(env.DB)
      .select()
      .from(schema.verification)
      .where(like(schema.verification.identifier, "email-code:%"));

    expect(Number(row?.value.split(":")[0])).toBeLessThanOrEqual(3);
  });

  test("a stranger's guesses don't count, and theirs doesn't replace it", async () => {
    const code = await codeFor("ada@example.com");
    const mine = jar;

    for (let i = 0; i < 5; i += 1)
      expect((await useCode("ada@example.com", wrong(code), env, {}, "a=b")).status).toBe(400);
    // Nor does the right code work for them.
    expect((await useCode("ada@example.com", code, env, {}, "a=b")).status).toBe(400);

    // They ask for one of their own, and use that one up.
    jar = "a=b";
    const theirs = await codeFor("ada@example.com");

    for (let i = 0; i < 4; i += 1) await useCode("ada@example.com", wrong(theirs));

    expect((await useCode("ada@example.com", code, env, {}, mine)).status).toBe(200);
  });

  test("asking again in the same browser replaces it", async () => {
    const first = await codeFor("ada@example.com");
    const second = await codeFor("ada@example.com");

    if (first !== second) expect((await useCode("ada@example.com", first)).status).toBe(400);
    expect((await useCode("ada@example.com", second)).status).toBe(200);
  });

  test("expires", async () => {
    const code = await codeFor("ada@example.com");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });

    try {
      expect((await useCode("ada@example.com", code)).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  test("is only good for the address it went to", async () => {
    const code = await codeFor("ada@example.com");
    expect((await useCode("eve@example.com", code)).status).toBe(400);
  });

  test("isn't stored in a form that gives it away", async () => {
    const code = await codeFor("ada@example.com");
    const rows = await createDb(env.DB).select().from(schema.verification);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
    const plainHash = Buffer.from(digest).toString("base64url");
    const stored = rows.map((row) => row.value).join(" ");
    expect(rows.length).toBeGreaterThan(0);
    expect(stored).not.toContain(code);
    expect(stored).not.toContain(plainHash);
  });

  test("can't set anything else on the new account", async () => {
    const code = await codeFor("ada@example.com");

    const extras: Record<string, string>[] = [
      { name: "Boss" },
      { image: "https://x.example/a.png" },
      { role: "operator" },
    ];

    for (const extra of extras)
      expect((await useCode("ada@example.com", code, env, extra)).status).toBe(400);

    expect((await useCode("ada@example.com", code)).status).toBe(200);
    expect((await userWith("ada@example.com"))?.role).toBeNull();
  });
});

describe("asking for a code", () => {
  test("answers the same whether or not the address has an account", async () => {
    await githubUser("known@example.com", true, 1);
    await githubUser("unverified@example.com", false, 2);

    const answers = await Promise.all(
      ["known@example.com", "unverified@example.com", "new@example.com"].map(async (email) => {
        const response = await askForCode(email);

        return { status: response.status, body: await response.text() };
      }),
    );

    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  });

  const askFrom = (ip: string, email = "ada@example.com", cookie = "a=b") =>
    app.request(
      `/api/auth/email-otp/send-verification-otp`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: env.BETTER_AUTH_URL,
          "cf-connecting-ip": ip,
        },
        body: JSON.stringify({ email, type: "sign-in" }),
      },
      env,
    );

  test("is limited for each address, however many places ask", async () => {
    for (let i = 0; i < 10; i += 1) expect((await askFrom(`192.0.2.${i}`)).status).toBe(200);
    const refused = await askFrom("192.0.2.99", "ADA@example.com");
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe("RATE_LIMITED");
    expect(codes()).toHaveLength(10);
    expect((await askForCode("bob@example.com")).status).toBe(200);
  });

  test("one place asking over and over doesn't use up the address's share", async () => {
    for (let i = 0; i < 20; i += 1) await askFrom("192.0.2.1");
    expect(codes()).toHaveLength(4);
    expect((await askFrom("192.0.2.2")).status).toBe(200);
  });

  test("a browser that signed in before still gets one when strangers used up the share", async () => {
    const signedIn = await useCode("ada@example.com", await codeFor("ada@example.com"));
    const known = testing.withSetCookies("a=b", signedIn);

    for (let i = 0; i < 12; i += 1) await askFrom(`192.0.2.${i}`);
    expect((await askFrom("192.0.2.50")).status).toBe(429);
    expect((await askFrom("192.0.2.50", "ada@example.com", known)).status).toBe(200);

    // It has a share too, and only for the address it signed in to.
    for (let i = 0; i < 3; i += 1) await askFrom("192.0.2.50", "ada@example.com", known);
    expect((await askFrom("192.0.2.50", "ada@example.com", known)).status).toBe(429);

    for (let i = 0; i < 10; i += 1) await askFrom(`192.0.2.${i}`, "bob@example.com");
    expect((await askFrom("192.0.2.51", "bob@example.com", known)).status).toBe(429);
  });

  test("is only for signing in", async () => {
    for (const type of ["email-verification", "forget-password"])
      expect((await askForCode("ada@example.com", env, { type })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("the plugin's other endpoints are off", async () => {
    for (const path of [
      "/email-otp/check-verification-otp",
      "/email-otp/verify-email",
      "/email-otp/request-password-reset",
      "/email-otp/reset-password",
      "/forget-password/email-otp",
      "/email-otp/request-email-change",
      "/email-otp/change-email",
    ]) {
      const response = await testing.call(env, `/auth${path}`, "", { email: "ada@example.com" });
      expect(response.status, path).toBe(404);
    }
  });
});

describe("where it's available", () => {
  const status = async (on: Env) =>
    (await testing.call(on, "/setup", "")).json<{ emailSignIn: boolean }>();

  test("the sign-in page can ask without a session", async () => {
    expect((await status(env)).emailSignIn).toBe(true);
  });

  test.each([
    ["the flag is off", { FLAGS: undefined }],
    ["the deploy sends no email", { EMAIL: undefined }],
  ])("nowhere when %s", async (_, missing) => {
    const code = await codeFor("ada@example.com");
    const without = { ...env, ...missing };
    expect((await status(without)).emailSignIn).toBe(false);

    for (const response of [
      await askForCode("ada@example.com", without),
      await useCode("ada@example.com", code, without),
    ]) {
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe("EMAIL_SIGN_IN_UNAVAILABLE");
    }

    expect(await userWith("ada@example.com")).toBeUndefined();
  });
});

describe("an address that's on a GitHub account", () => {
  test("verified there: the code opens that account and leaves GitHub on it", async () => {
    const user = await githubUser("octo@example.com", true, 41);
    const response = await useCode("octo@example.com", await codeFor("octo@example.com"));
    expect(response.status).toBe(200);
    expect((await sessionUser(response))?.id).toBe(user.id);
    const accounts = await createDb(env.DB).select().from(schema.account);
    expect(accounts).toMatchObject([{ userId: user.id, accountId: "41" }]);
  });

  test("not verified: no code is sent, and none can open or change the account", async () => {
    // A code from before the address was on the account.
    const code = await codeFor("octo@example.com");
    const user = await githubUser("octo@example.com", false, 42);

    const response = await useCode("octo@example.com", code);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("INVALID_OTP");
    expect(await sessionUser(response)).toBeUndefined();
    expect(await userWith("octo@example.com")).toMatchObject({ id: user.id, emailVerified: false });
    const accounts = await createDb(env.DB).select().from(schema.account);
    expect(accounts).toMatchObject([{ userId: user.id, accountId: "42" }]);

    expect((await askForCode("octo@example.com")).status).toBe(200);
    expect(codes()).toEqual([code]);
    expect(sent.at(-1)?.text).toContain("Sign in with GitHub instead");
  });
});

describe("signing in with GitHub to an address that signed up by email", () => {
  beforeEach(async () => {
    expect((await useCode("ada@example.com", await codeFor("ada@example.com"))).status).toBe(200);
  });

  test("verified on GitHub: it joins the same account", async () => {
    const response = await signInWithGitHub("ada@example.com", true, 51);
    expect(response.headers.get("location")).toBe("/runners");
    const user = await userWith("ada@example.com");
    expect((await sessionUser(response))?.id).toBe(user?.id);
    const accounts = await createDb(env.DB).select().from(schema.account);
    expect(accounts).toMatchObject([{ userId: user?.id, accountId: "51" }]);
  });

  test("not verified on GitHub: it's refused and nothing is linked", async () => {
    const response = await signInWithGitHub("ada@example.com", false, 52);
    expect(response.headers.get("location")).toBe("/login?error=account_not_linked");
    expect(await sessionUser(response)).toBeUndefined();
    expect(await createDb(env.DB).select().from(schema.account)).toEqual([]);
  });
});
