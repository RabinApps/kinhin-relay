import { z } from "zod";
import { APIError } from "better-auth/api";
import { eq } from "drizzle-orm";
import type { RequestContext } from "../request-context.ts";
import { createDb, schema } from "../db/index.ts";
import { AppError, type ErrorCode } from "@kinhin-relay/errors";
import { SITE_CLIENT_ID } from "./site-token.ts";

// Better Auth's device flow error body.
const DeviceErrorBody = z.object({ error: z.string() });

// Device codes have three kinds of client (auth.ts): `kinhin-relay connect` enrolling a machine
// (routes/machines/enroll.ts), an agent signing in with the OAuth device grant (routes/agents.ts),
// whose code names its OAuth client, and the Kinhin app or CLI signing a person in to the companion
// site (routes/access.ts). Each is approved for what the page said it was, and nothing else.
type DeviceCodeKind = "machine" | "agent" | "site";

export function deviceCodeKind(code: {
  oauthClientId: string | null;
  clientId: string | null;
}): DeviceCodeKind {
  if (code.oauthClientId) return "agent";

  return code.clientId === SITE_CLIENT_ID ? "site" : "machine";
}

/**
 * Ties a pending code to the signed-in user (Better Auth only lets that user approve or deny it)
 * and loads it, for an approval of `kind`. The dashboard only looks at codes through GET
 * /api/machines/device, which doesn't claim them, so this is where it happens.
 */
export async function claimDeviceCode(
  c: RequestContext,
  headers: Headers,
  userCode: string,
  kind: DeviceCodeKind,
) {
  try {
    await c.var.auth.api.deviceVerify({
      query: { user_code: userCode },
      headers,
    });
  } catch (error) {
    throw deviceError(error);
  }

  const [code] = await createDb(c.env.DB)
    .select()
    .from(schema.deviceCode)
    .where(eq(schema.deviceCode.userCode, userCode))
    .limit(1);

  if (!code || code.expiresAt < new Date()) throw new AppError("DEVICE_CODE_EXPIRED");

  if (deviceCodeKind(code) !== kind) throw new AppError("DEVICE_CODE_INVALID");

  if (code.status !== "pending") throw new AppError("DEVICE_CODE_USED");

  if (code.userId !== c.var.user!.id) throw new AppError("DEVICE_CODE_CLAIMED");

  return code;
}

/** Approves a code claimed with claimDeviceCode, so its client's next poll gets its tokens. */
export async function approveDeviceCode(c: RequestContext, headers: Headers, userCode: string) {
  try {
    await c.var.auth.api.deviceApprove({ body: { userCode }, headers });
  } catch (error) {
    throw deviceError(error);
  }
}

// Better Auth's device errors carry an RFC 8628 code in the body; give each its own code.
const DEVICE_ERRORS = new Map<string, ErrorCode>(
  Object.entries({
    expired_token: "DEVICE_CODE_EXPIRED",
    device_code_already_processed: "DEVICE_CODE_USED",
    access_denied: "DEVICE_CODE_CLAIMED",
  }),
);

export function deviceError(cause: unknown) {
  if (!(cause instanceof APIError)) return cause;
  const body = DeviceErrorBody.safeParse(cause.body);

  return new AppError(DEVICE_ERRORS.get(body.data?.error ?? "") ?? "DEVICE_CODE_INVALID", {
    cause,
  });
}
