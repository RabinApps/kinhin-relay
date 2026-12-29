/**
 * Invites to a workspace by email (workspace_invitation).
 *
 * The link holds 32 random bytes, and the row is found by their hash (its id), so reading the table
 * opens nothing. An invite is good for INVITE_DAYS, once, for someone signed in whose verified
 * address is the invited one. Having the link is not enough: mail gets forwarded.
 *
 * It also stops working when the person who sent it stops being an owner or admin, so someone taken
 * out of a workspace leaves no way back in. Rows are kept after they're used, cancelled or
 * replaced, to count what a person sent.
 */
import { AppError } from "@kinhin-relay/errors";
import { and, count, desc, eq, exists, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { MANAGER_ROLES } from "../auth/roles.ts";
import { base64url } from "../base64url.ts";
import { type Db, schema } from "../db/index.ts";
import { sha256Hex } from "../hash.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { DAY_MS } from "../time.ts";

export const INVITE_DAYS = 7;

/** How many invites a workspace can have waiting, and how many a person can send in a day. */
export const MAX_PENDING_INVITES = 50;

export const MAX_INVITES_PER_DAY = 50;

// Owners are made by an owner, from the people already in the workspace.
export const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  role: z.enum(["admin", "member"]),
});

type User = { id: string; name: string; email: string; emailVerified: boolean };

const invite = schema.workspaceInvitation;
const member = schema.workspaceMember;

/** SQL for an invite that can still be accepted. */
function isOpen(db: Db, now: Date) {
  const sender = db
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.workspaceId, invite.workspaceId),
        eq(member.userId, invite.inviterId),
        inArray(member.role, [...MANAGER_ROLES]),
      ),
    );

  return and(eq(invite.status, "pending"), gt(invite.expiresAt, now), exists(sender));
}

/** The workspace's open invites, newest first. */
export async function pendingInvites(db: Db, workspaceId: string) {
  const rows = await db
    .select({
      id: invite.id,
      email: invite.email,
      role: invite.role,
      expiresAt: invite.expiresAt,
      createdAt: invite.createdAt,
      invitedBy: schema.user.name,
    })
    .from(invite)
    .innerJoin(schema.user, eq(schema.user.id, invite.inviterId))
    .where(and(eq(invite.workspaceId, workspaceId), isOpen(db, new Date())))
    .orderBy(desc(invite.createdAt));

  return rows.map((row) => ({ ...row, role: inviteRole(row.role) }));
}

/**
 * Invites an address, in place of any invite it already had there. Returns the invite and its
 * link's token, which can't be read again: put it in the email and nowhere else.
 */
export async function createInvite(
  db: Db,
  {
    workspaceId,
    inviterId,
    email,
    role,
  }: { workspaceId: string; inviterId: string } & z.infer<typeof inviteSchema>,
) {
  const now = new Date();

  const [[already], [pending], [sent]] = await Promise.all([
    db
      .select({ id: member.id })
      .from(member)
      .innerJoin(schema.user, eq(schema.user.id, member.userId))
      .where(and(eq(member.workspaceId, workspaceId), eq(schema.user.email, email)))
      .limit(1),
    db
      .select({ invites: count() })
      .from(invite)
      .where(and(eq(invite.workspaceId, workspaceId), isOpen(db, now))),
    db
      .select({ invites: count() })
      .from(invite)
      .where(
        and(
          eq(invite.inviterId, inviterId),
          gt(invite.createdAt, new Date(now.getTime() - DAY_MS)),
        ),
      ),
  ]);

  if (already) throw new AppError("ALREADY_A_MEMBER");

  if ((pending?.invites ?? 0) >= MAX_PENDING_INVITES) throw new AppError("TOO_MANY_INVITES");

  if ((sent?.invites ?? 0) >= MAX_INVITES_PER_DAY)
    throw new AppError("RATE_LIMITED", {
      message: "You've sent as many invites as one person can in a day. Try again tomorrow.",
    });

  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));

  const row = {
    id: await sha256Hex(token),
    workspaceId,
    email,
    role,
    inviterId,
    expiresAt: new Date(now.getTime() + INVITE_DAYS * DAY_MS),
    createdAt: now,
  };

  await db.batch([
    db
      .update(invite)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(invite.workspaceId, workspaceId),
          eq(invite.email, email),
          eq(invite.status, "pending"),
        ),
      ),
    db.insert(invite).values(row),
  ]);

  return { token, id: row.id, email, role, expiresAt: row.expiresAt };
}

/** Cancels an open invite, so its link stops working. False when there's none to cancel. */
export async function cancelInvite(db: Db, workspaceId: string, id: string) {
  const cancelled = await db
    .update(invite)
    .set({ status: "cancelled" })
    .where(
      and(eq(invite.id, id), eq(invite.workspaceId, workspaceId), eq(invite.status, "pending")),
    )
    .returning({ id: invite.id });

  return cancelled.length > 0;
}

/** The invite a link's token opens with its workspace, or null when it's no longer good. */
export async function findInvite(db: Db, token: string) {
  const [row] = await db
    .select({
      id: invite.id,
      email: invite.email,
      role: invite.role,
      invitedBy: schema.user.name,
      workspace: schema.workspace,
    })
    .from(invite)
    .innerJoin(schema.workspace, eq(schema.workspace.id, invite.workspaceId))
    .innerJoin(schema.user, eq(schema.user.id, invite.inviterId))
    .where(and(eq(invite.id, await sha256Hex(token)), isOpen(db, new Date())))
    .limit(1);

  return row ? { ...row, role: inviteRole(row.role) } : null;
}

export type FoundInvite = NonNullable<Awaited<ReturnType<typeof findInvite>>>;

/**
 * Whether this person may accept an invite: "ready", or why not. Read the user from the database,
 * not from a session, whose cookie can be minutes old.
 */
export function inviteStanding(user: User, email: string) {
  if (user.email.toLowerCase() !== email.toLowerCase()) return "other_email" as const;

  return user.emailVerified ? ("ready" as const) : ("unverified" as const);
}

/**
 * Makes the user a member through an invite, once. The membership comes from the open invite in
 * the same statement, and using the invite up is in the same transaction, so two people, or two
 * clicks, can't both get in on one.
 *
 * Someone who's already in through GitHub keeps their place and the higher of the two roles, and
 * from then on losing access on GitHub doesn't take them out (src/github/memberships.ts).
 */
export async function acceptInvite(db: Db, user: User, found: FoundInvite) {
  const standing = inviteStanding(user, found.email);

  if (standing === "other_email")
    throw new AppError("INVITE_FOR_ANOTHER_EMAIL", {
      message: `This invite is for ${found.email}, and you're signed in as ${user.email}. Sign in as ${found.email} to accept it.`,
    });

  if (standing === "unverified")
    throw new AppError("INVITE_FOR_ANOTHER_EMAIL", {
      message: `Your account's address, ${user.email}, isn't verified on GitHub. Verify it there, sign in with GitHub again, and then accept the invite.`,
    });

  const now = new Date();
  const open = and(eq(invite.id, found.id), eq(invite.email, found.email), isOpen(db, now));

  const [, accepted] = await db.batch([
    db
      .insert(member)
      .select(
        db
          .select({
            id: sql<string>`${crypto.randomUUID()}`.as("id"),
            workspaceId: invite.workspaceId,
            userId: sql<string>`${user.id}`.as("user_id"),
            role: sql<string>`${invite.role}`.as("role"),
            source: sql<"invite">`'invite'`.as("source"),
            createdAt: sql<Date>`${now.getTime()}`.as("created_at"),
          })
          .from(invite)
          .where(open),
      )
      .onConflictDoUpdate({
        target: [member.workspaceId, member.userId],
        set: {
          source: sql`case when ${member.source} = 'github' then 'invite' else ${member.source} end`,
          role: sql`case when ${member.role} = 'member' then excluded.role else ${member.role} end`,
        },
      }),
    db.update(invite).set({ status: "accepted" }).where(open).returning({ role: invite.role }),
  ]);

  if (!accepted.length) throw new AppError("INVITE_INVALID");
  await recordEvent(db, {
    workspaceId: found.workspace.id,
    actorUserId: user.id,
    type: "member.joined",
    data: { name: user.name, email: user.email, role: found.role },
  });
}

// The column is Better Auth's, which allows any text or none.
const inviteRole = (role: string | null) =>
  role === "admin" ? ("admin" as const) : ("member" as const);
