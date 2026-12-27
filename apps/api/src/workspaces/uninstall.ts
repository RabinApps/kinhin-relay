/**
 * What happens to a workspace when its GitHub App installation goes away. A workspace that people
 * use only through GitHub goes with it (forgetInstallation in src/operator/admin-delete.ts). One
 * with something else in it stays, on a placeholder installation (placeholder.ts).
 */
import { and, asc, eq, gt, lt, ne } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { ensureOwner } from "./owners.ts";
import { placeholderInstallation } from "./placeholder.ts";

/**
 * Whether a workspace outlives its GitHub App installation. Each entry is a reason to keep it: add
 * one here for anything in a workspace that didn't come from GitHub and that people would miss.
 */
export async function keepsWorkspace(db: Db, workspaceId: string) {
  const reasons = await Promise.all([
    // It's connected to another forge.
    db
      .select({ id: schema.forgeConnection.id })
      .from(schema.forgeConnection)
      .where(eq(schema.forgeConnection.workspaceId, workspaceId))
      .limit(1),
    // Someone made it or was invited to it, rather than getting it from GitHub.
    db
      .select({ id: schema.workspaceMember.id })
      .from(schema.workspaceMember)
      .where(
        and(
          eq(schema.workspaceMember.workspaceId, workspaceId),
          ne(schema.workspaceMember.source, "github"),
        ),
      )
      .limit(1),
  ]);

  return reasons.some((rows) => rows.length > 0);
}

/**
 * Moves a workspace from the GitHub installation it's losing to a new placeholder, deletes what came
 * from GitHub, and deletes the installation. It's all one batch, which D1 runs as a transaction: a
 * failure changes nothing and a retry starts over, and once it has run there's no installation left
 * for a retry to find.
 *
 * Returns false, changing nothing, when nobody would be left to run the workspace.
 */
export async function moveToPlaceholder(
  db: Db,
  workspace: { id: string; name: string },
  installationId: number,
) {
  const owner = await ownerWhenNone(db, workspace.id, installationId);

  if (owner === null) return false;

  const placeholder = placeholderInstallation(workspace.name);
  const to = { installationId: placeholder.id };

  // Tables whose rows belong to a repo and an installation. Another forge's repo ids are negative
  // (src/forges/refs.ts): those rows move, and GitHub's go with the installation. Totals that name
  // no repo (job counts, waits and spend by day) can't be told apart, so they go too.
  const byRepo = [
    schema.workflowJob,
    schema.jobTiming,
    schema.jobTimingDaily,
    schema.workflowRun,
    schema.pullRequest,
    schema.signalDay,
    schema.pullRequestPaths,
    schema.pullRequestTestFailures,
    schema.pullRequestTestComment,
    schema.evaluation,
  ];

  // GitHub rows that hang off the workspace instead, which nothing else would delete.
  const byWorkspace = [
    schema.jobRetry,
    schema.autoJob,
    schema.repoRunnerOrder,
    schema.routeDecision,
    schema.jobType,
    schema.evaluation,
  ];

  await db.batch([
    db.insert(schema.githubInstallation).values(placeholder),
    db.update(schema.workspace).set(to).where(eq(schema.workspace.id, workspace.id)),
    db
      .update(schema.githubRepository)
      .set(to)
      .where(
        and(
          eq(schema.githubRepository.installationId, installationId),
          lt(schema.githubRepository.id, 0),
        ),
      ),
    ...byRepo.map((table) =>
      db
        .update(table)
        .set(to)
        .where(and(eq(table.installationId, installationId), lt(table.repositoryId, 0))),
    ),
    ...byWorkspace.map((table) =>
      db.delete(table).where(and(eq(table.workspaceId, workspace.id), gt(table.repositoryId, 0))),
    ),
    // Runners added from the GitHub org.
    db
      .delete(schema.machine)
      .where(
        and(eq(schema.machine.workspaceId, workspace.id), eq(schema.machine.source, "github")),
      ),
    // An owner from GitHub owns the workspace in their own right now. Everyone else from GitHub
    // leaves at their next sync, since GitHub no longer shows them the installation.
    db
      .update(schema.workspaceMember)
      .set({ source: "creator" })
      .where(
        and(
          eq(schema.workspaceMember.workspaceId, workspace.id),
          eq(schema.workspaceMember.role, "owner"),
          eq(schema.workspaceMember.source, "github"),
        ),
      ),
    ...(owner
      ? [
          db
            .insert(schema.workspaceMember)
            .values({
              id: crypto.randomUUID(),
              workspaceId: workspace.id,
              userId: owner,
              role: "owner",
              source: "creator",
            })
            .onConflictDoUpdate({
              target: [schema.workspaceMember.workspaceId, schema.workspaceMember.userId],
              set: { role: "owner", source: "creator" },
            }),
        ]
      : []),
    ensureOwner(db, workspace.id),
    db.delete(schema.githubInstallation).where(eq(schema.githubInstallation.id, installationId)),
  ]);

  return true;
}

/**
 * Who has to be put back as the owner: undefined while the workspace has one. The person who
 * uninstalls the App can lose their GitHub membership to a sync that runs before this does, which
 * would leave a workspace nobody can open, or hand it to a member they invited. So one without an
 * owner goes back to whoever installed the App, or whose personal account it was on. Null when nobody
 * is left and they have no account here either.
 */
async function ownerWhenNone(db: Db, workspaceId: string, installationId: number) {
  const members = await db
    .select({ role: schema.workspaceMember.role })
    .from(schema.workspaceMember)
    .where(eq(schema.workspaceMember.workspaceId, workspaceId));

  if (members.some(({ role }) => role === "owner")) return undefined;

  // With no installer to put back, ensureOwner picks one of the members who are left.
  return (await installerOf(db, installationId)) ?? (members.length > 0 ? undefined : null);
}

async function installerOf(db: Db, installationId: number) {
  const [installation] = await db
    .select()
    .from(schema.githubInstallation)
    .where(eq(schema.githubInstallation.id, installationId))
    .limit(1);

  const githubId =
    installation?.installerGithubId ??
    (installation?.accountType === "User" ? installation.accountId : null);

  if (!githubId) return null;

  const [account] = await db
    .select({ userId: schema.account.userId })
    .from(schema.account)
    .where(
      and(eq(schema.account.providerId, "github"), eq(schema.account.accountId, String(githubId))),
    )
    .orderBy(asc(schema.account.createdAt))
    .limit(1);

  return account?.userId ?? null;
}
