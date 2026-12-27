// What the dashboard says about each forge besides GitHub: its name, its words for what a
// connection covers, and how to make its access token (Settings → Git servers).
import type { ForgeConnection, ForgeScopeKind } from "@kinhin-relay/api-types";

export type ForgeId = ForgeConnection["forge"];

type Scope = {
  /** The choice in the form. */
  label: string;
  /** The name field's label and example. None for the whole server. */
  field?: string;
  example?: string;
  /** What the token's owner must be, after "Make it as". */
  as: string;
  /** The permissions to give the token, as the forge's form names them. */
  permissions: { name: string; level?: string; for: string }[];
  /** Something else this scope needs. */
  note?: string;
};

export type ForgeInfo = {
  name: string;
  /** The oldest version a connection works with. */
  minVersion: string;
  /** The address the form starts with. */
  address: string;
  /** The page that makes a token, under the server's address. */
  tokenPath: string;
  /** Where that page is, for someone finding it by hand, and how to fill it in. */
  tokenSteps: string;
  /** What a connection can cover, first the one the form starts with. */
  scopes: Partial<Record<ForgeScopeKind, Scope>> & { repository: Scope };
};

const REPOSITORY = {
  name: "repository",
  level: "Read and Write",
  for: "reads jobs and adds a runner for each one",
};

// Forgejo began as Gitea, and its token form asks for the same permissions.
const giteaScopes: ForgeInfo["scopes"] = {
  repository: {
    label: "One repository",
    field: "Repository",
    example: "acme/web",
    as: "someone with admin access to the repository",
    permissions: [REPOSITORY],
  },
  organization: {
    label: "An organization",
    field: "Organization",
    example: "acme",
    as: "an owner of the organization",
    permissions: [
      REPOSITORY,
      { name: "organization", level: "Read and Write", for: "adds the organization's webhook" },
    ],
  },
  server: {
    label: "The whole server",
    as: "a site administrator",
    permissions: [
      REPOSITORY,
      { name: "admin", level: "Read and Write", for: "adds the server's webhook" },
    ],
  },
};

const giteaLike = {
  address: "",
  tokenPath: "/user/settings/applications",
  tokenSteps:
    "Go to Settings › Applications and generate a token. Under Repository and Organization Access, choose All.",
  scopes: giteaScopes,
};

const API = { name: "api", for: "reads jobs, adds the webhook and adds a runner for each job" };

export const FORGES: Record<ForgeId, ForgeInfo> = {
  gitea: { ...giteaLike, name: "Gitea", minVersion: "28" },
  forgejo: { ...giteaLike, name: "Forgejo", minVersion: "15" },
  gitlab: {
    name: "GitLab",
    minVersion: "17.6",
    address: "https://gitlab.com",
    tokenPath: "/-/user_settings/personal_access_tokens?name=Kinhin+Pro&scopes=api",
    tokenSteps:
      "Go to Edit profile › Access › Personal access tokens and generate a legacy token. It expires after a year at most, so replace it here before then.",
    scopes: {
      repository: {
        label: "One project",
        field: "Project",
        example: "acme/web",
        as: "an owner of the project",
        permissions: [API],
      },
      organization: {
        label: "A group",
        field: "Group",
        example: "acme",
        as: "an owner of the group",
        permissions: [API],
        note: "Group webhooks need GitLab Premium or Ultimate. On the Free plan, connect each project.",
      },
    },
  },
};

// SAFETY: FORGES has exactly the forges, as its type says.
export const FORGE_IDS = Object.keys(FORGES) as ForgeId[];

export const SCOPE_KINDS = ["repository", "organization", "server"] as const;

/** The scopes a forge's server can be connected with. */
export const scopeKindsOf = (forge: ForgeId) =>
  SCOPE_KINDS.filter((kind) => FORGES[forge].scopes[kind]);

/** What the dashboard says about a scope. One the forge doesn't have reads as a repository. */
export const scopeOf = (forge: ForgeId, kind: ForgeScopeKind) =>
  FORGES[forge].scopes[kind] ?? FORGES[forge].scopes.repository;

/** The oldest versions a connection works with, in words. */
export const MIN_VERSIONS = `Gitea ${FORGES.gitea.minVersion}, Forgejo ${FORGES.forgejo.minVersion} or GitLab ${FORGES.gitlab.minVersion}, or a newer version`;

/** What a connection covers, in a few words: "acme/web" or "The whole server". */
export const scopeText = ({ scope }: Pick<ForgeConnection, "scope">) =>
  scope.kind === "server" ? "The whole server" : scope.name;

/** A server's address without the https://, for a heading. */
export const serverName = (serverUrl: string) => serverUrl.replace(/^https?:\/\//, "");

/** The server's token page, or null until `address` is one a browser can open. */
export function tokenPage(forge: ForgeId, address: string) {
  const url = URL.parse(address.trim());

  if (url?.protocol !== "https:" && url?.protocol !== "http:") return null;

  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${FORGES[forge].tokenPath}`;
}
