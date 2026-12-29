/**
 * Placeholder installations: the github_installation row behind a workspace that has no GitHub App
 * installation.
 *
 * Every workspace points at an installation (workspace.installation_id is required and unique), and
 * jobs, repos and usage hang off it. A workspace a person made by name, or one that outlived its
 * uninstalled App (uninstall.ts), gets a row that GitHub never made. Its id is negative, which GitHub's
 * never are, and its account_type is 'Workspace'.
 *
 * Its account_login is the workspace's name, which a person typed. Never match it against a GitHub
 * login: check isPlaceholderInstallation first.
 *
 * Imports only the schema, so anything that reads installations can use it.
 */
import { gt } from "drizzle-orm";
import { schema } from "../db/index.ts";

export const PLACEHOLDER_ACCOUNT_TYPE = "Workspace";

/** Whether an installation id is a placeholder's, so there is nothing on GitHub behind it. */
export function isPlaceholderInstallation(installationId: number) {
  return installationId < 0;
}

/** SQL for "a real GitHub App installation", for queries whose rows lead to a GitHub call. */
export function onGitHub() {
  return gt(schema.githubInstallation.id, 0);
}

/**
 * The row of a new placeholder installation. The id is 52 random bits, negated. Insert it with a
 * plain INSERT, so the one-in-quadrillions repeat fails instead of joining two workspaces.
 */
export function placeholderInstallation(name: string) {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
  const id = -((high % 2 ** 20) * 2 ** 32 + low + 1);

  return {
    id,
    accountId: id,
    accountLogin: name,
    accountType: PLACEHOLDER_ACCOUNT_TYPE,
    installerGithubId: null,
  } satisfies typeof schema.githubInstallation.$inferInsert;
}
