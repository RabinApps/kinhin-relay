// The token a companion site holds for someone who signed in through the Relay
// (site-sign-in.ts). It names the person and their Relay session, and only GET /api/access
// (routes/access.ts) takes it: its key is derived for this one use, so no other route's check
// (session tokens, agent access tokens, machine tokens) can pass it.

import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import type { Env } from "../env.ts";
import { agentIssuer } from "./agent-auth.ts";

const TOKEN_TYPE = "kinhin-site+jwt";
const KEY_PURPOSE = "kinhin-relay site token v1";

/**
 * The client_id the Kinhin app and CLI send to sign a person in to the companion site with a device
 * code. Its poll answers a site token, never a Relay session (site-sign-in.ts).
 */
export const SITE_CLIENT_ID = "kinhin-pro";

const Claims = z.object({
  sub: z.string().min(1),
  sid: z.string().min(1),
  device: z.literal(true).optional(),
});

/** The companion site's origin (KINHIN_PRO_URL), or null when this Relay has none. */
export function siteOrigin(env: Pick<Env, "KINHIN_PRO_URL">) {
  return env.KINHIN_PRO_URL ? new URL(env.KINHIN_PRO_URL).origin : null;
}

async function signingKey(env: Pick<Env, "BETTER_AUTH_SECRET">) {
  const encoder = new TextEncoder();

  const secret = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.BETTER_AUTH_SECRET),
    "HKDF",
    false,
    ["deriveBits"],
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: encoder.encode(KEY_PURPOSE),
    },
    secret,
    256,
  );

  return new Uint8Array(bits);
}

/**
 * A token for `site`, good until the Relay session it names would end. `device` marks one from a
 * device code: its session was made for it alone, so signing out may end that session.
 */
export async function issueSiteToken(
  env: Env,
  site: string,
  session: { id: string; userId: string; expiresAt: Date },
  { device = false } = {},
) {
  return new SignJWT({ sid: session.id, ...(device && { device }) })
    .setProtectedHeader({ alg: "HS256", typ: TOKEN_TYPE })
    .setIssuer(agentIssuer(env))
    .setAudience(site)
    .setSubject(session.userId)
    .setIssuedAt()
    .setExpirationTime(session.expiresAt)
    .sign(await signingKey(env));
}

/** Whose token it is and the session behind it, or null when it isn't a good one for `site`. */
export async function verifySiteToken(env: Env, site: string, token: string) {
  try {
    const { payload } = await jwtVerify(token, await signingKey(env), {
      algorithms: ["HS256"],
      typ: TOKEN_TYPE,
      issuer: agentIssuer(env),
      audience: site,
      requiredClaims: ["exp"],
    });

    const { sub, sid, device = false } = Claims.parse(payload);

    return { userId: sub, sessionId: sid, device };
  } catch {
    return null;
  }
}
