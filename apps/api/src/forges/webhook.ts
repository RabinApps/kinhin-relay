// POST /api/forges/hooks/:connectionId: where a connected server sends its webhooks. Public, since
// the connection's secret is the authentication. It only checks and queues; the work happens in
// src/forges/consumer.ts, so the server gets its answer at once.
import { AppError } from "@kinhin-relay/errors";
import { createDb } from "../db/index.ts";
import type { RequestInput } from "../effect/request.ts";
import type { RequestContext } from "../request-context.ts";
import { noteConnection, openConnection } from "./connections.ts";
import { enqueueForgeEvent, RELAY_LABEL, type ForgeMessage } from "./events.ts";
import type { ForgeEvent } from "./types.ts";

function messageOf(connectionId: string, event: ForgeEvent): ForgeMessage {
  if (event.kind === "job") return { connectionId, kind: "job", job: event.job };

  return event.job
    ? { connectionId, kind: "complete", job: event.job }
    : { connectionId, kind: "scan", label: RELAY_LABEL, looks: 3 };
}

export const forgeWebhookRoutes = {
  receive: async (c: RequestContext, input: RequestInput) => {
    const id = input.params.connectionId ?? "";
    const db = createDb(c.env.DB);
    const open = await openConnection(c.env, db, id);

    // The same answer for an unknown connection and a wrong secret, so neither can be told apart.
    if (!open || !(await open.forge.verifyWebhook(input.headers, input.text, open.webhookSecret)))
      throw new AppError("INVALID_TOKEN");

    await noteConnection(db, id, { eventAt: new Date() });

    const event = open.forge.readWebhook(input.headers, input.text, open.connection);

    if (event) await enqueueForgeEvent(c.env, messageOf(id, event));

    return { received: true };
  },
};
