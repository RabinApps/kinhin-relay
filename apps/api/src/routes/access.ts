// Who is calling a companion site (docs/site-sign-in.md): the site forwards the caller's bearer
// token, either the one site sign-in gave it or a machine's own, and gets back who that is and the
// workspaces they may use. Read live, so signing out, leaving a workspace or revoking a machine
// takes effect on the next request. Cookies are never read here.

import { and, eq, gt } from "drizzle-orm";
import { AppError } from "@kinhin-relay/errors";
import { z } from "zod";
import { createAuth } from "../auth/auth.ts";
import { bearerToken } from "../auth/bearer.ts";
import { approveDeviceCode, claimDeviceCode } from "../auth/device-codes.ts";
import { siteOrigin, verifySiteToken } from "../auth/site-token.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import type { RequestInput } from "../effect/request.ts";
import type { Env } from "../env.ts";
import { recheckMemberships } from "../github/memberships.ts";
import {
  machineWorkspaceIds,
  normalizeUserCode,
  verifyMachineToken,
} from "../machines/machines.ts";
import { waitUntil } from "../middleware/session.ts";
import type { RequestContext } from "../request-context.ts";

const DeviceApproveBody = z.object({ userCode: z.string().min(1).max(64) });

export const accessRoutes = {
  // Someone signing in to the companion site from the Kinhin app or CLI: /device shows the code, and
  // approving it here lets that client's next poll get a site token (auth/site-sign-in.ts). Deny is
  // POST /api/machines/deny.
  postDeviceApprove: async (c: RequestContext, input: RequestInput) => {
    if (!siteOrigin(c.env)) throw new AppError("NOT_FOUND");
    const parsed = DeviceApproveBody.safeParse(input.body);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const userCode = normalizeUserCode(parsed.data.userCode);
    await claimDeviceCode(c, input.headers, userCode, "site");
    await approveDeviceCode(c, input.headers, userCode);

    return { ok: true };
  },
  get: async (c: RequestContext, input: RequestInput) => {
    const site = siteOrigin(c.env);

    if (!site) throw new AppError("NOT_FOUND");
    input.response.headers.set("cache-control", "no-store");

    const token = bearerToken(input.headers);

    if (!token) throw new AppError("UNAUTHENTICATED");
    const db = createDb(c.env.DB);

    return (await machineAccess(c, db, token)) ?? (await userAccess(c, db, site, token));
  },
};

/** The machine a machine token is for, with the workspaces it takes jobs in. */
async function machineAccess(c: RequestContext, db: Db, token: string) {
  const machine = await verifyMachineToken(db, token);

  if (!machine) return null;

  const [ids, memberships] = await Promise.all([
    machineWorkspaceIds(db, machine),
    machine.userId ? ownerWorkspaces(c, db, machine.userId) : [],
  ]);

  return {
    kind: "machine" as const,
    id: machine.id,
    name: machine.name,
    // A machine only reads, so it's a member whatever its owner's role is.
    workspaces: memberships
      .filter(({ id }) => ids.includes(id))
      .map(({ id, name }) => ({ id, name, role: "member" })),
  };
}

/**
 * The owner's workspaces, rechecked as their own requests are, so a machine left running loses a
 * workspace its owner was removed from. None while GitHub can't vouch for the owner.
 */
async function ownerWorkspaces(c: RequestContext, db: Db, userId: string) {
  const recheck = await recheckMemberships(createAuth(c.env, waitUntil(c)), db, userId);

  return recheck === "unverified" ? [] : workspacesOf(db, userId);
}

async function userAccess(c: RequestContext, db: Db, site: string, token: string) {
  const person = await signedInPerson(c.env, db, site, token);

  if (!person) throw new AppError("INVALID_TOKEN");
  const auth = createAuth(c.env, waitUntil(c));

  if ((await recheckMemberships(auth, db, person.id)) === "unverified")
    throw new AppError("INVALID_TOKEN");

  return { kind: "user" as const, ...person, workspaces: await workspacesOf(db, person.id) };
}

/** The person a site token names, while the Relay session it came from lasts. */
async function signedInPerson(env: Env, db: Db, site: string, token: string) {
  const claims = await verifySiteToken(env, site, token);

  if (!claims) return null;

  const [person] = await db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
      image: schema.user.image,
    })
    .from(schema.session)
    .innerJoin(schema.user, eq(schema.user.id, schema.session.userId))
    .where(
      and(
        eq(schema.session.id, claims.sessionId),
        eq(schema.session.userId, claims.userId),
        gt(schema.session.expiresAt, new Date()),
      ),
    )
    .limit(1);

  return person ?? null;
}

const workspacesOf = (db: Db, userId: string) =>
  db
    .select({
      id: schema.workspace.id,
      name: schema.workspace.name,
      role: schema.workspaceMember.role,
    })
    .from(schema.workspaceMember)
    .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
    .where(eq(schema.workspaceMember.userId, userId))
    .orderBy(schema.workspaceMember.createdAt, schema.workspace.id);
