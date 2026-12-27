/**
 * Signing in with a code sent by email, for people without a GitHub account: Better Auth's
 * email-otp plugin with Kinhin Relay's own rules in front of it.
 *
 * The code is 6 digits, works once for CODE_MINUTES and three tries, and is stored as a hash keyed
 * with the deploy's secret (a plain hash of 6 digits is undone by trying all of them). An address
 * gets MAX_CODES_PER_HOUR codes, which also caps the guesses at it, and fewer for any one IP address.
 *
 * Whose account it opens:
 *
 * - No account has the address: signing in makes one, with the address verified.
 * - An account has it and Better Auth holds it as verified: signing in opens that account, however it
 *   was made. GitHub says it verified the address, and the code proves it again.
 * - An account has it but unverified (GitHub never confirmed it): no. Anyone can put an address they
 *   don't own on a GitHub account, so the two may be different people. Better Auth would take
 *   the GitHub sign-in off the account and hand it to whoever has the code. Instead the code is
 *   refused like a wrong one, and the email says to sign in with GitHub, so only the mailbox's owner
 *   learns there is an account.
 *
 * The other way around, signing in with GitHub links to an email account only when both GitHub and
 * Better Auth have the address as verified (`accountLinking` in auth.ts).
 *
 * Nobody is told whether an address has an account: asking for a code answers the same either way,
 * and what differs happens after the answer.
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import { ERRORS, type ErrorCode } from "@kinhin-relay/errors";
import { and, count, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { base64url } from "../base64url.ts";
import { createDb, schema } from "../db/index.ts";
import { sendEmail } from "../email.ts";
import type { Env } from "../env.ts";
import { evaluateFlag } from "../flags.ts";
import { log } from "../log.ts";

const CODE_MINUTES = 10;

const MAX_CODES_PER_HOUR = 10;

// From one IP address, so a stranger who keeps asking for codes doesn't use up the address's share.
const MAX_CODES_PER_HOUR_FROM_IP = 4;

const HOUR_MS = 60 * 60 * 1000;

const SEND_PATH = "/email-otp/send-verification-otp";

export const EMAIL_SIGN_IN_PATH = "/sign-in/email-otp";

/** The plugin's endpoints for what Kinhin Relay leaves off: passwords, and verifying or changing an address. */
export const DISABLED_EMAIL_PATHS = [
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/forget-password/email-otp",
  "/email-otp/request-email-change",
  "/email-otp/change-email",
];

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
): [ReturnType<typeof emailOTP>, BetterAuthPlugin] {
  return [
    emailOTP({
      otpLength: 6,
      expiresIn: CODE_MINUTES * 60,
      allowedAttempts: 3,
      storeOTP: { hash: (code) => keyedHash(env.BETTER_AUTH_SECRET, code) },
      sendVerificationOTP: async ({ email, otp }) => {
        await background(sendCode(env, email, otp));
      },
    }),
    {
      id: "email-sign-in-rules",
      hooks: {
        before: [
          {
            matcher: ({ path }) => path === SEND_PATH || path === EMAIL_SIGN_IN_PATH,
            handler: createAuthMiddleware(async (ctx) => {
              if (!(await emailSignInAvailable(env))) refuse("EMAIL_SIGN_IN_UNAVAILABLE");

              if (ctx.path === SEND_PATH) {
                const body = SendBody.safeParse(ctx.body);

                if (!body.success) return refuse("INVALID_REQUEST");

                const ip = ctx.headers?.get("cf-connecting-ip") ?? "";
                // Hashed, since an address and an IP together say who was where.
                const from = await keyedHash(env.BETTER_AUTH_SECRET, `${ip} ${body.data.email}`);

                // The IP's own share first: what it's refused doesn't count against the address.
                if (!(await countCode(env, `ip:${from}`, MAX_CODES_PER_HOUR_FROM_IP)))
                  refuse("RATE_LIMITED");

                if (!(await countCode(env, body.data.email, MAX_CODES_PER_HOUR)))
                  refuse("RATE_LIMITED");

                return;
              }

              const body = SignInBody.safeParse(ctx.body);

              if (!body.success) return refuse("INVALID_REQUEST");
              const account = await ctx.context.internalAdapter.findUserByEmail(body.data.email);

              // Answered as a wrong code.
              if (account && !account.user.emailVerified)
                throw new APIError("BAD_REQUEST", { code: "INVALID_OTP", message: "Invalid OTP" });
            }),
          },
        ],
      },
    },
  ];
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

async function keyedHash(secret: string, code: string) {
  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`email-sign-in:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(code))));
}
