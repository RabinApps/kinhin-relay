import type { InstallationRepo } from "@kinhin-relay/github-webhooks";
import { and, asc, desc, eq, gt, isNull, lt, lte, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { findInstallation } from "./installations.ts";

// Keeps github_repository in step with the repos each installation can see. Webhooks are the only
// writers: `installation` created brings the starting list, `installation_repositories` adds and
// removes, and `repository` events cover renames, visibility changes, transfers, deletes, and new
// repos in "All repositories" installs. The queue is unordered and retries, so every write is
// stamped with the event's receivedAt and never overwrites a row stamped later.

// D1 allows 100 bound parameters per statement. Each row binds 8, plus a few for the update.
const CHUNK = 10;

// Records repos the installation can see.
export function upsertRepositories(
  db: Db,
  installationId: number,
  repos: InstallationRepo[],
  observedAt: Date,
) {
  return writeRepositories(db, installationId, repos, observedAt, null);
}

// Marks repos the installation can no longer see. A tombstone row, not a delete (and written even
// for a repo we never stored), so a retried older "added" can't bring it back.
export function removeRepositories(
  db: Db,
  installationId: number,
  repos: InstallationRepo[],
  observedAt: Date,
) {
  return writeRepositories(db, installationId, repos, observedAt, observedAt);
}

// Skipped when the installation has no row (its event hasn't arrived yet, or it was uninstalled):
// `created` carries the full list, so nothing is lost.
async function writeRepositories(
  db: Db,
  installationId: number,
  repos: InstallationRepo[],
  observedAt: Date,
  removedAt: Date | null,
) {
  if (!repos.length || !(await findInstallation(db, installationId))) return;
  const table = schema.githubRepository;

  for (let i = 0; i < repos.length; i += CHUNK) {
    const rows = repos.slice(i, i + CHUNK).map((repo) => ({
      id: repo.id,
      installationId,
      fullName: repo.fullName,
      private: repo.private,
      removedAt,
      githubStateAt: observedAt,
    }));

    await db
      .insert(table)
      .values(rows)
      .onConflictDoUpdate({
        target: table.id,
        set: {
          installationId: sql`excluded.installation_id`,
          fullName: sql`excluded.full_name`,
          private: sql`excluded.private`,
          removedAt: sql`excluded.removed_at`,
          githubStateAt: sql`excluded.github_state_at`,
          updatedAt: sql`excluded.updated_at`,
        },
        // A tombstone from another installation (the repo was transferred out) never hides the
        // repo from the installation that now has it.
        setWhere: and(
          lte(table.githubStateAt, observedAt),
          removedAt ? eq(table.installationId, installationId) : undefined,
        ),
      });
  }
}

// A `repository` event. `deleted` removes the repo, and so does `transferred` to an account other
// than the installation's. Every other action (created, renamed, privatized, publicized,
// archived, edited, ...) carries the repo's current name and visibility.
export async function recordRepositoryEvent(
  db: Db,
  installationId: number,
  action: string | null,
  repo: InstallationRepo,
  observedAt: Date,
) {
  if (action === "deleted") return removeRepositories(db, installationId, [repo], observedAt);

  if (action === "transferred") {
    const installation = await findInstallation(db, installationId);
    const owner = repo.fullName.split("/")[0]?.toLowerCase();

    if (installation && owner !== installation.accountLogin.toLowerCase())
      return removeRepositories(db, installationId, [repo], observedAt);
  }

  await upsertRepositories(db, installationId, [repo], observedAt);
}

// How many of an account's private repos are searched for repo runners, one GitHub call each.
export const MAX_RUNNER_REPOS = 100;

/**
 * The private repos an installation still sees, where a repo runner could take jobs (machines
 * never take a public repo's jobs), up to one past MAX_RUNNER_REPOS so callers can tell there are
 * more. `id`, or `fullName` in any case, narrows it to one repo.
 */
export function privateRepos(
  db: Db,
  installationId: number,
  { id, fullName }: { id?: number; fullName?: string } = {},
) {
  return db
    .select({ id: schema.githubRepository.id, fullName: schema.githubRepository.fullName })
    .from(schema.githubRepository)
    .where(
      and(
        eq(schema.githubRepository.installationId, installationId),
        eq(schema.githubRepository.private, true),
        // Another forge's repos (src/forges/refs.ts) aren't on GitHub.
        gt(schema.githubRepository.id, 0),
        isNull(schema.githubRepository.removedAt),
        id === undefined ? undefined : eq(schema.githubRepository.id, id),
        fullName === undefined
          ? undefined
          : sql`lower(${schema.githubRepository.fullName}) = ${fullName.toLowerCase()}`,
      ),
    )
    .orderBy(asc(schema.githubRepository.fullName))
    .limit(MAX_RUNNER_REPOS + 1);
}

/**
 * A repo the installation can still see on GitHub, by owner/name in any case, or undefined. Given a
 * workspace instead, its installation. A connected server's repo can have the same name as one on
 * GitHub, so it's never the answer here: findForgeRepo finds those.
 */
export async function findRepo(
  db: Db,
  installation: number | { workspaceId: string },
  fullName: string,
) {
  const repo = schema.githubRepository;

  const [found] = await db
    .select({ id: repo.id, fullName: repo.fullName, private: repo.private })
    .from(repo)
    .where(
      and(
        installation instanceof Object
          ? ofWorkspace(installation.workspaceId)
          : eq(repo.installationId, installation),
        sql`lower(${repo.fullName}) = ${fullName.toLowerCase()}`,
        gt(repo.id, 0),
        isNull(repo.removedAt),
      ),
    )
    .limit(1);

  return found;
}

/** A connected server's repo in the workspace, by owner/name in any case, or undefined. */
export async function findForgeRepo(db: Db, workspaceId: string, fullName: string) {
  const repo = schema.githubRepository;

  const [found] = await db
    .select({ id: repo.id, fullName: repo.fullName, private: repo.private })
    .from(repo)
    .where(
      and(
        ofWorkspace(workspaceId),
        sql`lower(${repo.fullName}) = ${fullName.toLowerCase()}`,
        lt(repo.id, 0),
        isNull(repo.removedAt),
      ),
    )
    .orderBy(desc(repo.id))
    .limit(1);

  return found;
}

/** A repo by id, on GitHub or a connected server, or undefined when it's gone. */
export async function repoById(db: Db, id: number) {
  const repo = schema.githubRepository;

  const [found] = await db
    .select({ id: repo.id, fullName: repo.fullName, private: repo.private })
    .from(repo)
    .where(and(eq(repo.id, id), isNull(repo.removedAt)))
    .limit(1);

  return found;
}

/** The public repos a workspace's installation still sees, by owner/name. */
export async function publicRepos(db: Db, workspaceId: string) {
  const repo = schema.githubRepository;

  const rows = await db
    .select({ fullName: repo.fullName })
    .from(repo)
    .where(and(ofWorkspace(workspaceId), eq(repo.private, false), isNull(repo.removedAt)))
    .orderBy(asc(repo.fullName));

  return rows.map((row) => row.fullName);
}

// The repo row is on the workspace's installation.
const ofWorkspace = (workspaceId: string) =>
  sql`${schema.githubRepository.installationId} = (select ${schema.workspace.installationId} from ${schema.workspace} where ${schema.workspace.id} = ${workspaceId})`;
