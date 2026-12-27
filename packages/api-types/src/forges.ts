// Gitea, Forgejo and GitLab servers connected to a workspace (Settings → Git servers), as
// /api/forges/connections answers them.

export type ForgeScopeKind = "repository" | "organization" | "server";

/** A connected server. Never the token or the webhook secret. */
export interface ForgeConnection {
  id: string;
  forge: "gitea" | "forgejo" | "gitlab";
  /** With no trailing slash. */
  serverUrl: string;
  /** What it covers. `name` is the repository or organization (GitLab: group), empty for a server. */
  scope: { kind: ForgeScopeKind; name: string };
  version: string | null;
  /** The token's last characters. */
  tokenHint: string;
  /** Whether the server has Relay's webhook. Without it, Relay hears about no jobs. */
  webhook: boolean;
  lastEventAt: string | null;
  lastError: string | null;
  createdAt: string;
}

/** What POST /api/forges/connections takes. */
export interface NewForgeConnection {
  forge: ForgeConnection["forge"];
  serverUrl: string;
  scopeKind: ForgeScopeKind;
  /** Empty for the whole server. */
  scope: string;
  token: string;
}

/** What checking a connection again answers. A failed check's reason is in `lastError`. */
export interface ForgeConnectionCheck {
  ok: boolean;
  connection: ForgeConnection;
}

/** What disconnecting answers: whether the webhook is gone from the server too. */
export interface ForgeDisconnected {
  webhookRemoved: boolean;
}
