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

/** Forgets runs and jobs first seen before `cutoff`, once their own rows are purged. */
export async function purgeRefs(db: Db, kind: "run" | "job", cutoff: Date) {
  await db
    .delete(schema.forgeRef)
    .where(and(eq(schema.forgeRef.kind, kind), lt(schema.forgeRef.createdAt, cutoff)));
}
