// Sign-in for a companion site on another host, such as pro.kinhin.dev (docs/site-sign-in.md).
// The Relay's session cookie stays on the Relay's own host, so the site sends the browser here:
// someone signed in goes back with a single-use code, anyone else signs in first. The site's server
// trades the code, with the PKCE verifier only it knows, for a token (site-token.ts).
//
// The Kinhin app and CLI have no browser session to redirect, so they sign in to the same site with
// a device code the person approves at /device, and get the same kind of token.
//
// Only the site KINHIN_PRO_URL names can use this. Without that setting the endpoints don't exist.

import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { bearerToken } from "./bearer.ts";
import { issueSiteToken, SITE_CLIENT_ID, siteOrigin, verifySiteToken } from "./site-token.ts";

const AUTHORIZE_PATH = "/api/auth/site/authorize";
const CALLBACK_PATH = "/auth/callback";
const CODE_TTL_MS = 60 * 1000;

const AuthorizeQuery = z.object({
  redirect_uri: z.string(),
  state: z.string().regex(/^[\w.~-]{1,512}$/),
  // SHA-256 in base64url is always 43 characters.
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  code_challenge_method: z.literal("S256"),
});

const TokenBody = z.object({
  code: z.string().min(1).max(256),
  // RFC 7636's lengths and alphabet.
  code_verifier: z.string().regex(/^[\w.~-]{43,128}$/),
  redirect_uri: z.string(),
});

const DeviceTokenBody = z.object({ client_id: z.literal(SITE_CLIENT_ID) });

/** What a code stands for, kept in the verification table under the code's hash. */
const Grant = z.object({
  userId: z.string(),
  sessionId: z.string(),
  redirectUri: z.string(),
  challenge: z.string(),
});

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return base64url(new Uint8Array(digest));
}

const codeIdentifier = async (code: string) => `site-sign-in:${await sha256(code)}`;

const invalidGrant = () => new APIError("BAD_REQUEST", { error: "invalid_grant" });

export function siteSignIn(env: Env): BetterAuthPlugin[] {
  const site = siteOrigin(env);

  if (!site) return [];
  const callback = `${site}${CALLBACK_PATH}`;

  return [
    {
      id: "site-sign-in",
      endpoints: {
        siteAuthorize: createAuthEndpoint("/site/authorize", { method: "GET" }, async (ctx) => {
          const parsed = AuthorizeQuery.safeParse(ctx.query);

          // Answered here and never by redirect, so a bad request can't send anyone anywhere.
          if (!parsed.success || parsed.data.redirect_uri !== callback)
            throw new APIError("BAD_REQUEST", { error: "invalid_request" });

          const query = parsed.data;
          ctx.setHeader("cache-control", "no-store");
          ctx.setHeader("referrer-policy", "no-referrer");

          // Read past the cookie cache, so a session that just ended gives out no code.
          const signedIn = await getSessionFromCtx(ctx, { disableCookieCache: true });

          if (!signedIn) {
            const here = `${AUTHORIZE_PATH}?${new URLSearchParams(query)}`;

            throw ctx.redirect(`/login?${new URLSearchParams({ redirect: here })}`);
          }

          const code = base64url(crypto.getRandomValues(new Uint8Array(32)));

          await ctx.context.internalAdapter.createVerificationValue({
            identifier: await codeIdentifier(code),
            value: JSON.stringify({
              userId: signedIn.user.id,
              sessionId: signedIn.session.id,
              redirectUri: query.redirect_uri,
              challenge: query.code_challenge,
            } satisfies z.infer<typeof Grant>),
            expiresAt: new Date(Date.now() + CODE_TTL_MS),
          });

          throw ctx.redirect(`${callback}?${new URLSearchParams({ code, state: query.state })}`);
        }),
        siteToken: createAuthEndpoint(
          "/site/token",
          { method: "POST", body: z.unknown() },
          async (ctx) => {
            ctx.setHeader("cache-control", "no-store");
            const body = TokenBody.safeParse(ctx.body);

            if (!body.success) throw invalidGrant();

            // Deletes the row and returns it in one statement, so of two exchanges only one gets it,
            // and a wrong verifier uses the code up.
            const stored = await ctx.context.internalAdapter.consumeVerificationValue(
              await codeIdentifier(body.data.code),
            );

            if (!stored) throw invalidGrant();
            const grant = Grant.parse(JSON.parse(stored.value));

            if (
              grant.redirectUri !== body.data.redirect_uri ||
              grant.challenge !== (await sha256(body.data.code_verifier))
            )
              throw invalidGrant();

            // They may have signed out since the code was made.
            const [session] = await createDb(env.DB)
              .select()
              .from(schema.session)
              .where(
                and(
                  eq(schema.session.id, grant.sessionId),
                  eq(schema.session.userId, grant.userId),
                  gt(schema.session.expiresAt, new Date()),
                ),
              )
              .limit(1);

            if (!session) throw invalidGrant();

            return ctx.json({
              token: await issueSiteToken(env, site, session),
              expiresAt: session.expiresAt.toISOString(),
            });
          },
        ),
        // Ends a device sign-in, and only that: a token the site got by redirect shares the
        // person's dashboard session, which the site has no say over.
        siteSignOut: createAuthEndpoint("/site/sign-out", { method: "POST" }, async (ctx) => {
          ctx.setHeader("cache-control", "no-store");
          const token = ctx.headers && bearerToken(ctx.headers);
          const claims = token ? await verifySiteToken(env, site, token) : null;

          if (!claims?.device) throw new APIError("UNAUTHORIZED", { error: "invalid_token" });

          await createDb(env.DB)
            .delete(schema.session)
            .where(
              and(
                eq(schema.session.id, claims.sessionId),
                eq(schema.session.userId, claims.userId),
              ),
            );

          return ctx.json({ success: true });
        }),
      },
      hooks: {
        after: [
          {
            // Better Auth answers an approved device code with the person's Relay session. This
            // client only signs in to the site, so it gets a site token in the same place.
            matcher: (ctx) =>
              ctx.path === "/device/token" && DeviceTokenBody.safeParse(ctx.body).success,
            handler: createAuthMiddleware(async (ctx) => {
              const signedIn = ctx.context.newSession;

              if (!signedIn) return;

              return ctx.json({
                access_token: await issueSiteToken(env, site, signedIn.session, { device: true }),
                token_type: "Bearer",
                expires_in: Math.floor((signedIn.session.expiresAt.getTime() - Date.now()) / 1000),
                scope: "",
              });
            }),
          },
        ],
      },
    },
  ];
}
