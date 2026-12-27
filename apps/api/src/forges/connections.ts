// A workspace's connections to Gitea, Forgejo and GitLab servers (Settings → Git servers): connect,
// check, replace the token and disconnect, and opening one to call its server. The token and the
// webhook secret go in encrypted, bound to their row, and never come back out.
import type {
  ForgeConnection,
  ForgeConnectionCheck,
  NewForgeConnection,
} from "@kinhin-relay/api-types";
import { AppError } from "@kinhin-relay/errors";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { dashboardUrl } from "../email.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";
import { openToken, sealToken, tokenHint } from "../providers/connections/provider-tokens.ts";
import { forgeOf } from "./index.ts";
import { refusePrivateName } from "./resolve.ts";
import { serverAddress } from "./server-url.ts";
import { type Forge, type ForgeClient, ForgeProblem, type OpenConnection } from "./types.ts";

const table = schema.forgeConnection;

type Row = typeof table.$inferSelect;

// last_event_at moves at most this often, so a busy server doesn't write a row per webhook.
const EVENT_NOTE_MS = 60_000;

// How long disconnecting waits for the server before giving up on removing the webhook.
const REMOVE_WEBHOOK_MS = 10_000;

/** Where a connection's server sends its webhooks. */
export const webhookUrl = (env: Pick<Env, "DASHBOARD_URL" | "BETTER_AUTH_URL">, id: string) =>
  `${dashboardUrl(env)}/api/forges/hooks/${id}`;

// What each secret is sealed for, with the connection's id: neither opens in another row or column.
const SEALED = { token: "forge-token", webhookSecret: "forge-webhook-secret" } as const;

/** What the dashboard sees of a connection: never the token or the webhook secret. */
const present = (row: Row): ForgeConnection => ({
  id: row.id,
  forge: row.forge,
  serverUrl: row.serverUrl,
  scope: { kind: row.scopeKind, name: row.scope },
  version: row.serverVersion,
  tokenHint: row.tokenHint,
  webhook: row.webhookId !== null,
  lastEventAt: row.lastEventAt?.toISOString() ?? null,
  lastError: row.lastError,
  createdAt: row.createdAt.toISOString(),
});

/** The workspace's connections, oldest first. */
export async function listForgeConnections(db: Db, workspaceId: string) {
  const rows = await db
    .select()
    .from(table)
    .where(eq(table.workspaceId, workspaceId))
    .orderBy(table.createdAt, table.id);

  return rows.map(present);
}

const readRow = async (db: Db, id: string) =>
  (await db.select().from(table).where(eq(table.id, id)).limit(1)).at(0) ?? null;

/** The workspace's own connection. Another workspace's reads as not there. */
async function requireRow(db: Db, workspaceId: string, id: string) {
  const row = await readRow(db, id);

  if (row?.workspaceId !== workspaceId) throw new AppError("FORGE_NOT_CONNECTED");

  return row;
}

const opened = (row: Row, token: string): OpenConnection => ({
  id: row.id,
  workspaceId: row.workspaceId,
  forge: row.forge,
  serverUrl: row.serverUrl,
  scope: { kind: row.scopeKind, name: row.scope },
  token,
});

async function openRow(env: Env, row: Row) {
  const [token, webhookSecret] = await Promise.all([
    openToken(env, row.id, SEALED.token, row.token),
    openToken(env, row.id, SEALED.webhookSecret, row.webhookSecret),
  ]);

  return { connection: opened(row, token), webhookSecret, forge: forgeOf(row.forge) };
}

/** A connection with its secrets opened, or null when it's gone. */
export async function openConnection(
  env: Env,
  db: Db,
  id: string,
): Promise<{ connection: OpenConnection; webhookSecret: string; forge: Forge } | null> {
  const row = await readRow(db, id);

  return row && openRow(env, row);
}

/** The client for an opened connection, once its server's name is known not to lead somewhere private. */
export async function openClient(env: Env, connection: OpenConnection): Promise<ForgeClient> {
  await refusePrivateName(env, connection.serverUrl);

  return forgeOf(connection.forge).client(connection);
}

/** The client for a connection's server, or null when the connection is gone. */
export async function clientOf(env: Env, db: Db, id: string): Promise<ForgeClient | null> {
  const open = await openConnection(env, db, id);

  return open && openClient(env, open.connection);
}

/**
 * Notes how a connection is doing, for its card: why the last call to its server failed (null once
 * one works), and when it last sent an event. Writes only when the error changes, and an event at
 * most once a minute.
 */
export async function noteConnection(
  db: Db,
  id: string,
  { error, eventAt }: { error?: string | null; eventAt?: Date },
) {
  if (error !== undefined)
    await db
      .update(table)
      .set({ lastError: error })
      .where(and(eq(table.id, id), sql`${table.lastError} is not ${error}`));

  if (eventAt)
    await db
      .update(table)
      .set({ lastEventAt: eventAt })
      .where(
        and(
          eq(table.id, id),
          or(
            isNull(table.lastEventAt),
            lt(table.lastEventAt, new Date(eventAt.getTime() - EVENT_NOTE_MS + 1)),
          ),
        ),
      );
}

/**
 * What to tell the person about a failed call. A ForgeProblem says what to fix. Anything else, which
 * may quote whatever the address answered, goes to the log and reads as unreachable. Neither ever
 * holds the secrets.
 */
function failure(cause: unknown, row: Pick<Row, "id" | "forge">, secrets: string[]): AppError {
  if (cause instanceof AppError) return cause;

  const message = secrets.reduce(
    (text, secret) => text.replaceAll(secret, "[secret]"),
    errorMessage(cause),
  );

  if (cause instanceof ForgeProblem) return new AppError("FORGE_REFUSED", { message });

  log.warn("forge.call_failed", "a call to a connected server failed", {
    connectionId: row.id,
    forge: row.forge,
    error: message,
  });

  return new AppError("FORGE_UNREACHABLE");
}

/** The scope as stored: no surrounding slashes or spaces, and empty for the whole server. */
function scopeName({ scopeKind, scope, forge }: NewForgeConnection) {
  if (scopeKind === "server") return "";
  const name = scope.trim().replace(/^\/+|\/+$/g, "");

  if (scopeKind === "repository" && !name.includes("/"))
    throw new ForgeProblem(
      forge === "gitlab"
        ? "Enter the project's full path, such as acme/web."
        : "Enter the repository as owner/name, such as acme/web.",
    );

  if (!name)
    throw new ForgeProblem(
      forge === "gitlab" ? "Enter the group's path." : "Enter the organization's name.",
    );

  return name;
}

const newSecret = () =>
  [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** Adds the webhook to the server and keeps its id. One whose id can't be kept is removed again. */
async function addWebhook(env: Env, db: Db, client: ForgeClient, id: string, secret: string) {
  const webhookId = await client.addWebhook(webhookUrl(env, id), secret);

  try {
    await db.update(table).set({ webhookId }).where(eq(table.id, id));
  } catch (error) {
    await client.removeWebhook(webhookId).catch(() => {});
    throw error;
  }

  return webhookId;
}

/**
 * Connects a server: checks the address and token, saves the row, then adds the webhook. The row
 * goes in first because the server may send its first event before addWebhook returns, and comes out
 * again when the webhook can't be added.
 */
export async function connectForge(
  env: Env,
  db: Db,
  input: NewForgeConnection & { workspaceId: string; userId: string },
): Promise<ForgeConnection> {
  const id = crypto.randomUUID();
  const { workspaceId, forge, token } = input;
  const webhookSecret = newSecret();

  try {
    const serverUrl = serverAddress(input.serverUrl, {
      allowPrivate: env.KINHIN_RELAY_PRIVATE_FORGES === "true",
    });

    const client = await openClient(env, {
      id,
      workspaceId,
      forge,
      serverUrl,
      scope: { kind: input.scopeKind, name: scopeName(input) },
      token,
    });

    const { version, scope } = await client.check();

    const [sealedToken, sealedSecret] = await Promise.all([
      sealToken(env, id, SEALED.token, token),
      sealToken(env, id, SEALED.webhookSecret, webhookSecret),
    ]);

    const [row] = await db
      .insert(table)
      .values({
        id,
        workspaceId,
        forge,
        serverUrl,
        scopeKind: scope.kind,
        scope: scope.name,
        token: sealedToken,
        tokenHint: tokenHint(token),
        webhookSecret: sealedSecret,
        serverVersion: version,
        createdBy: input.userId,
      })
      .onConflictDoNothing()
      .returning();

    if (!row) throw new AppError("FORGE_ALREADY_CONNECTED");

    try {
      return present({ ...row, webhookId: await addWebhook(env, db, client, id, webhookSecret) });
    } catch (error) {
      await db.delete(table).where(eq(table.id, id));
      throw error;
    }
  } catch (error) {
    throw failure(error, { id, forge }, [token, webhookSecret]);
  }
}

/**
 * Checks a connection with `token`, adds the webhook if it's missing, and saves what changed.
 * Throws an AppError with the reason when the server refuses it.
 */
async function recheck(env: Env, db: Db, row: Row, newToken?: string) {
  const { connection, webhookSecret } = newToken
    ? {
        connection: opened(row, newToken),
        webhookSecret: await openToken(env, row.id, SEALED.webhookSecret, row.webhookSecret),
      }
    : await openRow(env, row);

  try {
    const client = await openClient(env, connection);
    const { version } = await client.check();

    if (row.webhookId === null) await addWebhook(env, db, client, row.id, webhookSecret);

    await db
      .update(table)
      .set({
        serverVersion: version,
        lastError: null,
        ...(newToken && {
          token: await sealToken(env, row.id, SEALED.token, newToken),
          tokenHint: tokenHint(newToken),
        }),
      })
      .where(eq(table.id, row.id));
  } catch (error) {
    throw failure(error, row, [connection.token, webhookSecret]);
  }
}

/** Checks a saved connection still works, and notes why when it doesn't. */
export async function checkForgeConnection(
  env: Env,
  db: Db,
  workspaceId: string,
  id: string,
): Promise<ForgeConnectionCheck> {
  const row = await requireRow(db, workspaceId, id);

  const problem = await recheck(env, db, row).then(
    () => null,
    (cause: unknown) => {
      if (cause instanceof AppError && cause.code.startsWith("FORGE_")) return cause.message;
      throw cause;
    },
  );

  if (problem !== null) await noteConnection(db, id, { error: problem });

  return {
    ok: problem === null,
    connection: present(await requireRow(db, workspaceId, id)),
  };
}

/** Saves a new token once it passes the same check. The old one stays when it doesn't. */
export async function replaceForgeToken(
  env: Env,
  db: Db,
  { workspaceId, id, token }: { workspaceId: string; id: string; token: string },
) {
  await recheck(env, db, await requireRow(db, workspaceId, id), token);

  return present(await requireRow(db, workspaceId, id));
}

/** Removes the webhook from the server, giving up after REMOVE_WEBHOOK_MS. */
async function removeWebhook(env: Env, row: Row, webhookId: string) {
  const { connection } = await openRow(env, row);
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      openClient(env, connection).then((client) => client.removeWebhook(webhookId)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), REMOVE_WEBHOOK_MS);
      }),
    ]);
  } catch (error) {
    throw failure(error, row, [connection.token]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Forgets a connection, after removing its webhook from the server when that still works. Its
 * repositories and refs go with the row. Finished jobs and runs stay as history until retention
 * drops them: they carry the repository's name, and forge_ref never reuses an id, so another
 * connection's jobs can't take their place.
 */
export async function disconnectForge(env: Env, db: Db, workspaceId: string, id: string) {
  const row = await requireRow(db, workspaceId, id);

  const webhookRemoved =
    row.webhookId === null ||
    (await removeWebhook(env, row, row.webhookId).then(
      () => true,
      () => false,
    ));

  await db.delete(table).where(eq(table.id, id));

  return { connection: present(row), webhookRemoved };
}
