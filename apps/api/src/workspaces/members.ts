/**
 * Taking people out of a workspace, for the ones GitHub didn't put there. GitHub's members come and
 * go with their access to the App's installation (src/github/memberships.ts): taken out here, the
 * next sync would only add them again.
 */
import { AppError } from "@kinhin-relay/errors";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { removeUserMachinesFromWorkspace } from "../machines/machines.ts";

const member = schema.workspaceMember;

/** How each member got in, by user id. */
export async function memberSources(db: Db, workspaceId: string) {
  const rows = await db
    .select({ userId: member.userId, source: member.source })
    .from(member)
    .where(eq(member.workspaceId, workspaceId));

  return Object.fromEntries(rows.map((row) => [row.userId, row.source]));
}

/**
 * Takes a member out: `actor` is the owner or admin doing it, or the member leaving. Only an owner
 * can take out an owner, and the last owner stays. All of it is checked in the delete itself, so two
 * owners leaving at once can't both go.
 */
export async function removeMember(
  db: Db,
  workspaceId: string,
  userId: string,
  actor: { userId: string; role: string },
) {
  const leaving = actor.userId === userId;

  const removed = await db
    .delete(member)
    .where(
      and(
        eq(member.workspaceId, workspaceId),
        eq(member.userId, userId),
        ne(member.source, "github"),
        leaving || actor.role === "owner" ? undefined : ne(member.role, "owner"),
        or(
          ne(member.role, "owner"),
          sql`exists (
            select 1 from workspace_member o
            where o.workspace_id = ${workspaceId} and o.role = 'owner' and o.user_id <> ${userId}
          )`,
        ),
      ),
    )
    .returning({ id: member.id });

  if (!removed.length) throw await whyKept(db, workspaceId, userId, leaving ? "owner" : actor.role);

  const [user] = await db
    .select({ name: schema.user.name })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1);

  await removeUserMachinesFromWorkspace(db, userId, workspaceId);
  await db
    .update(schema.session)
    .set({ activeWorkspaceId: null })
    .where(
      and(eq(schema.session.userId, userId), eq(schema.session.activeWorkspaceId, workspaceId)),
    );
  await recordEvent(db, {
    workspaceId,
    actorUserId: actor.userId,
    type: "member.removed",
    data: { memberName: user?.name ?? "A member", left: leaving },
  });
}

async function whyKept(db: Db, workspaceId: string, userId: string, actorRole: string) {
  const [row] = await db
    .select({ role: member.role, source: member.source })
    .from(member)
    .where(and(eq(member.workspaceId, workspaceId), eq(member.userId, userId)))
    .limit(1);

  if (!row) return new AppError("NOT_FOUND");

  if (row.source === "github") return new AppError("MEMBER_FROM_GITHUB");

  if (actorRole !== "owner")
    return new AppError("FORBIDDEN", { message: "Only an owner can remove an owner." });

  return new AppError("LAST_OWNER");
}
