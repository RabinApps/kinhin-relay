// What travels on the forge events queue: what a connected server's webhook said, and Relay's own
// notes to look at a server again. src/forges/consumer.ts reads it.
import type { Env } from "../env.ts";
import type { ForgeJob } from "./types.ts";

export const FORGE_EVENTS_QUEUE = "kinhin-relay-forge-events";

/** The label a relay job runs on, on every forge. */
export const RELAY_LABEL = "kinhin-relay";

export type ForgeMessage = { connectionId: string } & (
  | { kind: "job"; job: ForgeJob }
  // A job whose webhook left out its labels: read it from the server first.
  | { kind: "complete"; job: ForgeJob }
  // Look for queued jobs on a label. `looks` counts the looks left for a job expected any moment.
  | { kind: "scan"; label: string; looks?: number }
);

export async function enqueueForgeEvent(env: Env, message: ForgeMessage, delaySeconds?: number) {
  await env.FORGE_EVENTS.send(message, delaySeconds === undefined ? undefined : { delaySeconds });
}
