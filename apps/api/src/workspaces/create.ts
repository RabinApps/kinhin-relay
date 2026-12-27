/**
 * Workspaces a person makes by name, for a team whose code isn't on GitHub. (Installing the GitHub
 * App makes a workspace of its own, src/github/installations.ts.)
 */
import { and, count, eq } from "drizzle-orm";
import { AppError } from "@kinhin-relay/errors";
import { z } from "zod";
import { type Db, schema } from "../db/index.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { addHomelessMachines } from "../machines/machines.ts";
import { placeholderInstallation } from "./placeholder.ts";

/** How many workspaces one person can make. */
export const MAX_CREATED_WORKSPACES = 20;

export const workspaceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  // The name goes in emails and page titles: letters of any script, but nothing invisible that
  // could make one name pass for another.
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);

/**
 * Makes a workspace called `name`, owned by the user, and returns its id. The installation, the
 * workspace and its owner are one batch, so a failure leaves nothing behind.
 */
export async function createWorkspace(
  db: Db,
  user: { id: string; name: string; email: string },
  name: string,
) {
  const member = schema.workspaceMember;

  const [made] = await db
    .select({ workspaces: count() })
    .from(member)
    .where(and(eq(member.userId, user.id), eq(member.source, "creator")));

  if ((made?.workspaces ?? 0) >= MAX_CREATED_WORKSPACES) throw new AppError("TOO_MANY_WORKSPACES");

  const installation = placeholderInstallation(name);
  const id = crypto.randomUUID();
  await db.batch([
    db.insert(schema.githubInstallation).values(installation),
    db
      .insert(schema.workspace)
      .values({ id, installationId: installation.id, name, slug: workspaceSlug(name) }),
    db.insert(member).values({
      id: crypto.randomUUID(),
      workspaceId: id,
      userId: user.id,
      role: "owner",
      source: "creator",
    }),
  ]);
  await recordEvent(db, {
    workspaceId: id,
    actorUserId: user.id,
    type: "member.joined",
    data: { name: user.name, email: user.email, role: "owner" },
  });
  // A machine approved before they had any workspace starts taking jobs here.
  await addHomelessMachines(db, user.id, id);

  return { id, name };
}

/**
 * The name in lowercase letters, digits and dashes, with random characters after it. They are always
 * there: a GitHub workspace's slug is its account's login, and feature flags can be set by slug, so
 * a name someone typed must never become the slug of another account.
 */
function workspaceSlug(name: string) {
  const base = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);

  return `${base || "workspace"}-${suffix}`;
}
