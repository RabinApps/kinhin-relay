import type { ForgeConnection, ForgeDisconnected } from "@kinhin-relay/api-types";
import { AppError } from "@kinhin-relay/errors";
import { ForgeId } from "@kinhin-relay/machine-protocol";
import { z } from "zod";
import { recordChange } from "../auth/changes.ts";
import type { RequestInput } from "../effect/request.ts";
import { requireFlag } from "../flags.ts";
import type { RequestContext } from "../request-context.ts";
import {
  checkForgeConnection,
  connectForge,
  disconnectForge,
  listForgeConnections,
  replaceForgeToken,
} from "./connections.ts";

const Token = z.string().trim().min(8).max(4096);

const ConnectBody = z.object({
  forge: ForgeId,
  serverUrl: z.string().trim().min(1).max(2048),
  scopeKind: z.enum(["repository", "organization", "server"]),
  scope: z.string().trim().max(512).default(""),
  token: Token,
});

const TokenBody = z.object({ token: Token });

const guard = requireFlag("forges");

/** The body parsed with `schema`. */
function parse<T>(schema: z.ZodType<T>, input: RequestInput): T {
  const parsed = schema.safeParse(input.body);

  if (parsed.success) return parsed.data;

  throw new AppError("INVALID_REQUEST", {
    message: parsed.error.issues.some((issue) => issue.path[0] === "token")
      ? "Paste the whole token."
      : undefined,
  });
}

/** Notes a change to a connection in Activity. */
const recorded = (
  c: RequestContext,
  change: "connected" | "token_replaced" | "disconnected",
  { forge, serverUrl, scope }: ForgeConnection,
) =>
  recordChange(c, c.var.workspace.id, {
    type: "settings.forge_connection",
    data: { change, forge, server: new URL(serverUrl).host, scope: scope.name },
  });

// Settings → Git servers. Any member can look; owners and admins change them (ManagerMiddleware).
// Agent tokens reach none of these: they aren't in agent-auth.ts's AGENT_ROUTES.
export const forgeConnectionRoutes = {
  list: async (c: RequestContext) => {
    await guard(c);

    return { connections: await listForgeConnections(c.var.db, c.var.workspace.id) };
  },
  connect: async (c: RequestContext, input: RequestInput) => {
    await guard(c);

    const connection = await connectForge(c.env, c.var.db, {
      ...parse(ConnectBody, input),
      workspaceId: c.var.workspace.id,
      userId: c.var.user!.id,
    });

    await recorded(c, "connected", connection);

    return connection;
  },
  check: async (c: RequestContext, input: RequestInput) => {
    await guard(c);

    return await checkForgeConnection(c.env, c.var.db, c.var.workspace.id, input.params.id ?? "");
  },
  replaceToken: async (c: RequestContext, input: RequestInput) => {
    await guard(c);

    const connection = await replaceForgeToken(c.env, c.var.db, {
      ...parse(TokenBody, input),
      workspaceId: c.var.workspace.id,
      id: input.params.id ?? "",
    });

    await recorded(c, "token_replaced", connection);

    return connection;
  },
  disconnect: async (c: RequestContext, input: RequestInput): Promise<ForgeDisconnected> => {
    await guard(c);

    const { connection, webhookRemoved } = await disconnectForge(
      c.env,
      c.var.db,
      c.var.workspace.id,
      input.params.id ?? "",
    );

    await recorded(c, "disconnected", connection);

    return { webhookRemoved };
  },
};
