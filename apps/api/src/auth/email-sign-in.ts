/**
 * Signing in with a code sent by email, for people without a GitHub account. Better Auth has a plugin
 * for this, but it keeps one code for each address, so anyone who knows an address could use up its
 * three tries or replace its code. Here a code belongs to the browser that asked for it.
 *
 * The browser gets a random id in a cookie (REQUEST_COOKIE), and the code is stored under that id and
 * the address. Without the cookie a guess is refused before it counts, and asking for a code
 * elsewhere leaves this one alone. The code is 6 digits, works once for CODE_MINUTES and
 * MAX_TRIES tries, and is stored as a hash keyed with the deploy's secret (a plain hash of 6 digits is
 * undone by trying all of them).
 *
 * An address gets MAX_CODES_PER_HOUR codes, which also caps the guesses at it, and fewer for any one
 * IP address. Someone with many IP addresses could still use all of that up, so a browser that has
 * signed in to the address before (KNOWN_COOKIE) has a share of its own.
 *
 * Whose account it opens:
 *
 * - No account has the address: signing in makes one, with the address verified.
 * - An account has it and Better Auth holds it as verified: signing in opens that account, however it
 *   was made. GitHub says it verified the address, and the code proves it again.
 * - An account has it but unverified (GitHub never confirmed it): no. Anyone can put an address they
 *   don't own on a GitHub account, so the two may be different people. The code is refused like a
 *   wrong one, and the email says to sign in with GitHub, so only the mailbox's owner learns there is
 *   an account.
 *
 * The other way around, signing in with GitHub links to an email account only when both GitHub and
 * Better Auth have the address as verified (`accountLinking` in auth.ts).
 *
 * Nobody is told whether an address has an account: asking for a code answers the same either way,
 * and what differs happens after the answer.
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { parseUserOutput } from "better-auth/db";
import { ERRORS, type ErrorCode } from "@kinhin-relay/errors";
import { and, count, eq, gt, like, lt } from "drizzle-orm";
import { z } from "zod";
import { base64url } from "../base64url.ts";
import { createDb, schema } from "../db/index.ts";
import { sendEmail } from "../email.ts";
import type { Env } from "../env.ts";
import { evaluateFlag } from "../flags.ts";
import { log } from "../log.ts";

const CODE_MINUTES = 10;

const MAX_TRIES = 3;

const MAX_CODES_PER_HOUR = 10;

// From one IP address, so a stranger who keeps asking for codes doesn't use up the address's share.
const MAX_CODES_PER_HOUR_FROM_IP = 4;

const HOUR_MS = 60 * 60 * 1000;

const REQUEST_COOKIE = "email_code_request";

const KNOWN_COOKIE = "email_code_known";

const KNOWN_DAYS = 180;

// The paths Better Auth's own client plugin calls (apps/web/src/lib/auth-client.ts).
const SEND_PATH = "/email-otp/send-verification-otp";

export const EMAIL_SIGN_IN_PATH = "/sign-in/email-otp";

/**
 * Whether people can sign in by email here: the deploy sends email and the "forges" flag is on. Nobody
 * is signed in yet, so the flag is asked without a person or a workspace, and a rule that turns it
 * on for some of them doesn't count.
 */
export async function emailSignInAvailable(env: Env) {
  return Boolean(env.EMAIL) && (await evaluateFlag(env.FLAGS, "forges", {}));
}

/** The name of someone who signed up by email: what's before the @, since nothing else is known. */
export const nameFromEmail = (email: string) => email.split("@")[0] || email;

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

// Strict, so nobody sets a name, a picture or anything else on a new account through here.
// `oauth_query` is the agent sign-in's (agent-auth.ts), which carries on after the code.
const SendBody = z.strictObject({
  email,
  type: z.literal("sign-in"),
  oauth_query: z.unknown().optional(),
});

const SignInBody = z.strictObject({
  email,
  otp: z.string(),
  oauth_query: z.unknown().optional(),
});

export function emailSignIn(
  env: Env,
  background: (promise: Promise<void>) => Promise<void>,
): BetterAuthPlugin {
  const secret = env.BETTER_AUTH_SECRET;

  return {
    id: "email-sign-in",
    endpoints: {
      sendSignInCode: createAuthEndpoint(
        SEND_PATH,
        { method: "POST", use: [formCsrfMiddleware], body: z.unknown() },
        async (ctx) => {
          if (!(await emailSignInAvailable(env))) refuse("EMAIL_SIGN_IN_UNAVAILABLE");
          const body = SendBody.safeParse(ctx.body);

          if (!body.success) return refuse("INVALID_REQUEST");
          const { email } = body.data;
          const known = ctx.context.createAuthCookie(KNOWN_COOKIE);
          const device = await ctx.getSignedCookie(known.name, secret);

          const ip = ctx.headers?.get("cf-connecting-ip") ?? "";
          await takeShare(env, { email, ip, device: device || null });

          const cookie = ctx.context.createAuthCookie(REQUEST_COOKIE, {
            maxAge: CODE_MINUTES * 60,
          });

          // The same browser asking again replaces its code.
          const request = (await ctx.getSignedCookie(cookie.name, secret)) || crypto.randomUUID();

          const code = newCode();
          await saveCode(env, request, email, code);
          await ctx.setSignedCookie(cookie.name, request, secret, cookie.attributes);
          await background(sendCode(env, email, code));

          return ctx.json({ success: true });
        },
      ),
      signInWithCode: createAuthEndpoint(
        EMAIL_SIGN_IN_PATH,
        { method: "POST", body: z.unknown() },
        async (ctx) => {
          if (!(await emailSignInAvailable(env))) refuse("EMAIL_SIGN_IN_UNAVAILABLE");
          const body = SignInBody.safeParse(ctx.body);

          if (!body.success) return refuse("INVALID_REQUEST");
          const { email, otp } = body.data;
          const cookie = ctx.context.createAuthCookie(REQUEST_COOKIE);
          const request = await ctx.getSignedCookie(cookie.name, secret);
          const adapter = ctx.context.internalAdapter;
          const account = await adapter.findUserByEmail(email);

          // Someone else's browser, or an unverified account: answered as a wrong code.
          if (!request || (account && !account.user.emailVerified)) throw wrongCode();
          await useCode(env, request, email, otp);

          const user =
            account?.user ??
            (await adapter.createUser(
              { email, emailVerified: true, name: nameFromEmail(email) },
              { method: "email-otp" },
            ));

          const session = await adapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });

          const known = ctx.context.createAuthCookie(KNOWN_COOKIE, {
            maxAge: KNOWN_DAYS * 24 * 60 * 60,
          });

          await ctx.setSignedCookie(
            known.name,
            await deviceFor(secret, email, crypto.randomUUID()),
            secret,
            known.attributes,
          );

          return ctx.json({
            token: session.token,
            user: parseUserOutput(ctx.context.options, user),
          });
        },
      ),
    },
  };
}

const wrongCode = () =>
  new APIError("BAD_REQUEST", { code: "INVALID_OTP", message: "Invalid code" });

/** Six digits, each code as likely as any other. */
function newCode() {
  const limit = 4_294_000_000;
  let [number = 0] = crypto.getRandomValues(new Uint32Array(1));

  while (number >= limit) [number = 0] = crypto.getRandomValues(new Uint32Array(1));

  return String(number % 1_000_000).padStart(6, "0");
}

/** A known browser's cookie: its own id, and the address it signed in to, hashed. */
const deviceFor = async (secret: string, email: string, id: string) =>
  `${id}.${await keyedHash(secret, `known ${id} ${email}`)}`;

/** Counts the code against whoever is asking, and refuses when they've had their share. */
async function takeShare(
  env: Env,
  { email, ip, device }: { email: string; ip: string; device: string | null },
) {
  const secret = env.BETTER_AUTH_SECRET;
  const [id = ""] = device?.split(".") ?? [];

  if (device && device === (await deviceFor(secret, email, id))) {
    if (!(await countCode(env, `known:${id}`, MAX_CODES_PER_HOUR_FROM_IP))) refuse("RATE_LIMITED");

    return;
  }

  // Hashed, since an address and an IP together say who was where.
  const from = await keyedHash(secret, `${ip} ${email}`);

  // The IP's own share first: what it's refused doesn't count against the address.
  if (!(await countCode(env, `ip:${from}`, MAX_CODES_PER_HOUR_FROM_IP))) refuse("RATE_LIMITED");

  if (!(await countCode(env, email, MAX_CODES_PER_HOUR))) refuse("RATE_LIMITED");
}

const codeKey = async (env: Env, request: string, email: string) =>
  `email-code:${await keyedHash(env.BETTER_AUTH_SECRET, `request ${request} ${email}`)}`;

const codeHash = (env: Env, request: string, email: string, code: string) =>
  keyedHash(env.BETTER_AUTH_SECRET, `code ${request} ${email} ${code}`);

async function saveCode(env: Env, request: string, email: string, code: string) {
  const db = createDb(env.DB);
  const table = schema.verification;
  const identifier = await codeKey(env, request, email);
  const now = Date.now();

  await db.batch([
    db.delete(table).where(eq(table.identifier, identifier)),
    // Nobody comes back for these: the codes people never typed, and last hour's counts.
    db
      .delete(table)
      .where(and(like(table.identifier, "email-code%"), lt(table.expiresAt, new Date(now)))),
    db.insert(table).values({
      id: crypto.randomUUID(),
      identifier,
      value: `0:${await codeHash(env, request, email, code)}`,
      expiresAt: new Date(now + CODE_MINUTES * 60_000),
    }),
  ]);
}

/** Uses up the browser's code for the address, or throws. */
async function useCode(env: Env, request: string, email: string, code: string) {
  const db = createDb(env.DB);
  const table = schema.verification;
  const identifier = await codeKey(env, request, email);

  const [row] = await db
    .select()
    .from(table)
    .where(and(eq(table.identifier, identifier), gt(table.expiresAt, new Date())))
    .limit(1);

  if (!row) throw wrongCode();
  const [tries = "", hash = ""] = row.value.split(":");

  if (Number(tries) >= MAX_TRIES)
    throw new APIError("FORBIDDEN", { code: "TOO_MANY_ATTEMPTS", message: "Too many attempts" });

  // The try is counted before the code is looked at, and only one request can take each, so guesses
  // sent at once don't get extra tries.
  const taken = `${Number(tries) + 1}:${hash}`;

  const counted = await db
    .update(table)
    .set({ value: taken })
    .where(and(eq(table.id, row.id), eq(table.value, row.value)))
    .returning({ id: table.id });

  if (counted.length === 0 || hash !== (await codeHash(env, request, email, code)))
    throw wrongCode();

  const used = await db.delete(table).where(eq(table.id, row.id)).returning({ id: table.id });

  if (used.length === 0) throw wrongCode();
}

// Better Auth turns only its own error class into an answer.
function refuse(code: ErrorCode): never {
  const { status, message } = ERRORS[code];
  throw new APIError(status, { code, message });
}

/**
 * Counts one more code for `who`, unless they've had their share this hour. The count is in D1, so
 * it holds across Workers and IP addresses. Counted before it's checked, so requests at once can't
 * all slip under the cap.
 */
async function countCode(env: Env, who: string, share: number) {
  const db = createDb(env.DB);
  const table = schema.verification;
  const identifier = `email-code-sent:${who}`;
  const id = crypto.randomUUID();
  const now = new Date();
  await db
    .insert(table)
    .values({ id, identifier, value: "", expiresAt: new Date(now.getTime() + HOUR_MS) });

  const [sent] = await db
    .select({ codes: count() })
    .from(table)
    .where(and(eq(table.identifier, identifier), gt(table.expiresAt, now)));

  if ((sent?.codes ?? 0) <= share) return true;
  // A refused request doesn't push back when the next one is allowed.
  await db.delete(table).where(eq(table.id, id));

  return false;
}

async function sendCode(env: Env, email: string, code: string) {
  try {
    const [user] = await createDb(env.DB)
      .select({ emailVerified: schema.user.emailVerified })
      .from(schema.user)
      .where(eq(schema.user.email, email))
      .limit(1);

    await sendEmail(env, {
      to: email,
      template: "sign-in-code",
      context: { code: user && !user.emailVerified ? null : code, minutes: CODE_MINUTES },
    });
  } catch (error) {
    log.error("auth.sign_in_code_failed", "sign-in code not sent", { error });
  }
}

async function keyedHash(secret: string, text: string) {
  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`email-sign-in:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text))));
}
