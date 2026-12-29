// Settings → Git servers for the dev preview (lib/sample/answers.ts), like /api/forges/connections.
import type {
  ForgeConnection,
  ForgeConnectionCheck,
  JsonObject,
  NewForgeConnection,
} from "@kinhin-relay/api-types";
import { FORGES } from "@/lib/forges";
import { sampleParam } from "./param";

// The connections answer.
interface SampleConnections {
  connections: ForgeConnection[];
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** Two servers that work and one whose token expired; `?sample=none` has none yet. */
export function sampleForgeConnections(): SampleConnections {
  if (sampleParam() === "none") return { connections: [] };

  return {
    connections: [
      {
        id: "sample-gitea",
        forge: "gitea",
        serverUrl: "https://git.acme.dev",
        scope: { kind: "organization", name: "acme" },
        version: "28.5.0",
        tokenHint: "4f1c",
        webhook: true,
        lastEventAt: ago(4),
        lastError: null,
        createdAt: ago(60 * 24 * 12),
      },
      {
        id: "sample-gitlab",
        forge: "gitlab",
        serverUrl: "https://gitlab.com",
        scope: { kind: "repository", name: "acme/mobile/ios-app" },
        version: "18.7.1",
        tokenHint: "x9Qz",
        webhook: true,
        lastEventAt: ago(52),
        lastError: null,
        createdAt: ago(60 * 24 * 5),
      },
      {
        id: "sample-forgejo",
        forge: "forgejo",
        serverUrl: "https://code.acme.dev/forge",
        scope: { kind: "server", name: "" },
        version: "15.0.2",
        tokenHint: "77ab",
        webhook: true,
        lastEventAt: ago(60 * 27),
        lastError: "The server doesn't accept the token any more. Replace it with a new one.",
        createdAt: ago(60 * 24 * 40),
      },
    ],
  };
}

/** What connecting answers: the server as it was typed. */
export function sampleForgeConnected(body: JsonObject): ForgeConnection {
  // SAFETY: the dashboard's own form made this body, and sample answers serve only the dashboard.
  const { forge, serverUrl, scopeKind, scope, token } = body as JsonObject & NewForgeConnection;

  return {
    id: `sample-${Date.now()}`,
    forge,
    serverUrl: serverUrl.replace(/\/+$/, ""),
    scope: { kind: scopeKind, name: scope },
    version: `${FORGES[forge].minVersion}.0.0`,
    tokenHint: token.slice(-4),
    webhook: true,
    lastEventAt: null,
    lastError: null,
    createdAt: ago(0),
  };
}

const sampleOf = (id: string) =>
  sampleForgeConnections().connections.find((connection) => connection.id === id) ??
  sampleForgeConnections().connections[0]!;

export const sampleForgeCheck = (id: string): ForgeConnectionCheck => ({
  ok: sampleOf(id).lastError === null,
  connection: sampleOf(id),
});

export const sampleForgeToken = (id: string, body: JsonObject): ForgeConnection => ({
  ...sampleOf(id),
  tokenHint: String(body.token).slice(-4),
  lastError: null,
});
