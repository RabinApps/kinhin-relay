// The GitHub App a self-hosted deploy created on the dashboard's first-run page (src/routes/setup.ts).
//
// A deploy that sets GITHUB_APP_ID and the rest uses those, as the hosted service does. A one-click
// deploy from alchemy.new sets none of them, so the first person to open its dashboard creates the
// App with GitHub's manifest flow, and its credentials land in D1 (the github_app table), sealed
// with PROVIDER_TOKEN_KEY. Every entry point (the Worker's fetch, queue and cron handlers, each
// Durable Object and the Workflow) calls useStoredGitHubApp first, which fills the env's
// GITHUB_APP_* values from that row, so the code that reads them doesn't change.
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { openToken, sealToken } from "../providers/connections/provider-tokens.ts";

// Sealed values are bound to this pair as additional data (provider-tokens.ts).
const SEAL_SCOPE = "instance";
const SEAL_KIND = "github-app";

/** The App's values the env carries, in the env's own names. */
type StoredGitHubApp = {
  GITHUB_APP_ID: string;
  GITHUB_APP_SLUG: string;
  GITHUB_APP_CLIENT_ID: string;
  GITHUB_APP_CLIENT_SECRET: string;
  privateKey: string;
  origin: string;
};

/** What setup saves: GitHub's answer to the manifest conversion, and where the App points. */
export type NewGitHubApp = {
  appId: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  owner: string;
  htmlUrl: string;
  origin: string;
};

// One isolate reads the row once. Setup clears it after saving.
let cached: StoredGitHubApp | undefined;

/** Forget the cached row. Tests call it to undo what they stored. */
export function forgetStoredGitHubApp() {
  cached = undefined;
}

/** Whether the deploy's own settings name a GitHub App. */
export const hasDeployedGitHubApp = (env: Pick<Env, "GITHUB_APP_ID">) => env.GITHUB_APP_ID !== "";

async function readStoredGitHubApp(env: Env): Promise<StoredGitHubApp | undefined> {
  if (cached) return cached;

  const [row] = await createDb(env.DB)
    .select()
    .from(schema.githubApp)
    .where(eq(schema.githubApp.id, 1))
    .limit(1);

  if (!row) return undefined;

  cached = {
    GITHUB_APP_ID: row.appId,
    GITHUB_APP_SLUG: row.slug,
    GITHUB_APP_CLIENT_ID: row.clientId,
    GITHUB_APP_CLIENT_SECRET: await openToken(env, SEAL_SCOPE, SEAL_KIND, row.clientSecret),
    privateKey: await openToken(env, SEAL_SCOPE, SEAL_KIND, row.privateKey),
    origin: row.origin,
  };

  return cached;
}

/**
 * Fills the env's GITHUB_APP_* values, and the dashboard URLs the deploy left empty, from the App
 * setup stored. A deploy that names its own App keeps it. A failed read leaves the env as it was,
 * so the request fails the way it would without an App (GITHUB_APP_NOT_CONFIGURED).
 */
export async function useStoredGitHubApp(env: Env): Promise<void> {
  if (hasDeployedGitHubApp(env)) return;

  try {
    const stored = await readStoredGitHubApp(env);

    if (!stored) return;
    const { privateKey, origin, ...values } = stored;
    Object.assign(env, values, {
      GITHUB_APP_PRIVATE_KEY: { get: () => Promise.resolve(privateKey) },
    });

    if (!env.BETTER_AUTH_URL)
      Object.assign(env, {
        BETTER_AUTH_URL: origin,
        DASHBOARD_URL: origin,
        AGENTS_MCP_URL: `${origin}/mcp`,
      });
  } catch (error) {
    log.error("github.stored_app_unreadable", "stored github app unreadable", { error });
  }
}

/** Saves the App setup created. Only the first App is kept: a second save throws. */
export async function saveStoredGitHubApp(env: Env, app: NewGitHubApp) {
  await createDb(env.DB)
    .insert(schema.githubApp)
    .values({
      id: 1,
      appId: String(app.appId),
      slug: app.slug,
      clientId: app.clientId,
      clientSecret: await sealToken(env, SEAL_SCOPE, SEAL_KIND, app.clientSecret),
      privateKey: await sealToken(env, SEAL_SCOPE, SEAL_KIND, app.privateKey),
      owner: app.owner,
      htmlUrl: app.htmlUrl,
      origin: app.origin,
    });
  forgetStoredGitHubApp();
}
