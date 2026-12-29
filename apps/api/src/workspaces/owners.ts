import { and, eq, ne, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";

/**
 * The statement that gives a workspace an owner when nobody else in it is one: its longest-standing
 * admin, or its longest-standing member without one, picking people who didn't come from GitHub
 * first. `leaving` is someone about to go, who doesn't count. It changes nothing while there's
 * another owner, so it can run in any batch, more than once.
 */
export function ensureOwner(db: Db, workspaceId: string, leaving = "") {
  const member = schema.workspaceMember;

  return db
    .update(member)
    .set({
      role: "owner",
      // The GitHub sync must not take the only owner out again.
      source: sql`case when ${member.source} = 'github' then 'creator' else ${member.source} end`,
    })
    .where(
      and(
        eq(member.workspaceId, workspaceId),
        ne(member.userId, leaving),
        sql`${member.id} = (
          select m.id from workspace_member m
          where m.workspace_id = ${workspaceId} and m.user_id <> ${leaving}
          order by m.role = 'admin' desc, m.source <> 'github' desc, m.created_at, m.id
          limit 1
        )`,
        sql`not exists (
          select 1 from workspace_member o
          where o.workspace_id = ${workspaceId} and o.role = 'owner' and o.user_id <> ${leaving}
        )`,
      ),
    );
}
