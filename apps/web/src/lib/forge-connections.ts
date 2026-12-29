import type {
  ForgeConnection,
  ForgeConnectionCheck,
  ForgeDisconnected,
  NewForgeConnection,
} from "@kinhin-relay/api-types";
import { api } from "@/lib/api";

// Settings → Git servers (/api/forges/connections). Only there while the "forges" flag is on.
const PATH = "/forges/connections";

export const listForgeConnections = () => api<{ connections: ForgeConnection[] }>(PATH);

export const connectForge = (connection: NewForgeConnection) =>
  api<ForgeConnection>(PATH, { method: "POST", body: JSON.stringify(connection) });

export const checkForge = (id: string) =>
  api<ForgeConnectionCheck>(`${PATH}/${id}/check`, { method: "POST", body: "{}" });

export const replaceForgeToken = (id: string, token: string) =>
  api<ForgeConnection>(`${PATH}/${id}/token`, { method: "PUT", body: JSON.stringify({ token }) });

export const disconnectForge = (id: string) =>
  api<ForgeDisconnected>(`${PATH}/${id}`, { method: "DELETE" });
