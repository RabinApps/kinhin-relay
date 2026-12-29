// Local numeric ids for another forge's repositories, runs and jobs (forge_ref in db/schema.ts).
import { and, eq, inArray, lt } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";

type RefKind = (typeof schema.forgeRef.$inferSelect)["kind"];

/** Whether an id is one of ours: another forge's repository, run or job. GitHub's are positive. */
export const isForgeId = (id: number) => id < 0;

/** The local id of something on a forge, made the first time it's seen. Always negative. */
export async function localId(
  db: Db,
  ref: { connectionId: string; kind: RefKind; externalId: string; url: string | null },
): Promise<number> {
  const [row] = await db
    .insert(schema.forgeRef)
    .values(ref)
    .onConflictDoUpdate({
      target: [schema.forgeRef.connectionId, schema.forgeRef.kind, schema.forgeRef.externalId],
      set: { url: ref.url },
    })
    .returning({ id: schema.forgeRef.id });

  // An upsert always returns its row.
  if (!row) throw new Error(`No forge_ref row for ${ref.kind} ${ref.externalId}`);

  return -row.id;
}

export interface ForgeRef {
  connectionId: string;
  externalId: string;
  url: string | null;
}

/** What local ids stand for, by id. GitHub's ids and unknown ones are left out. */
export async function refsOf(db: Db, ids: number[]): Promise<Map<number, ForgeRef>> {
  const found = new Map<number, ForgeRef>();
  const ours = [...new Set(ids.filter(isForgeId))];

  // D1 allows 100 bound parameters per statement.
  for (let i = 0; i < ours.length; i += 90) {
    const rows = await db
      .select()
      .from(schema.forgeRef)
      .where(
        inArray(
          schema.forgeRef.id,
          ours.slice(i, i + 90).map((id) => -id),
        ),
      );

    for (const row of rows)
      found.set(-row.id, {
        connectionId: row.connectionId,
        externalId: row.externalId,
        url: row.url,
      });
  }

  return found;
}

/** Longer than any table keeps a run or job, so an id is never forgotten while a row uses it. */
export const REF_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

/** Forgets runs and jobs first seen before `cutoff`. Repositories stay with their connection. */
export async function purgeRefs(db: Db, cutoff: Date) {
  await db
    .delete(schema.forgeRef)
    .where(
      and(inArray(schema.forgeRef.kind, ["run", "job"]), lt(schema.forgeRef.createdAt, cutoff)),
    );
}

/** The connected server a repository is on, or null for one on GitHub. */
export async function forgeOfRepo(db: Db, repositoryId: number) {
  if (!isForgeId(repositoryId)) return null;

  const [row] = await db
    .select({ id: schema.forgeConnection.forge, connectionId: schema.forgeConnection.id })
    .from(schema.githubRepository)
    .innerJoin(
      schema.forgeConnection,
      eq(schema.forgeConnection.id, schema.githubRepository.connectionId),
    )
    .where(eq(schema.githubRepository.id, repositoryId))
    .limit(1);

  return row ?? null;
}

/** A job's and its run's ids on their forge, or null when the job isn't stored. */
export async function forgeJobRefs(db: Db, jobId: number) {
  const [job] = await db
    .select({ runId: schema.workflowJob.runId })
    .from(schema.workflowJob)
    .where(eq(schema.workflowJob.id, jobId))
    .limit(1);

  if (!job) return null;

  const refs = await refsOf(db, [jobId, job.runId]);
  const externalId = refs.get(jobId)?.externalId;
  const runExternalId = refs.get(job.runId)?.externalId;

  return externalId && runExternalId ? { externalId, runExternalId } : null;
}
