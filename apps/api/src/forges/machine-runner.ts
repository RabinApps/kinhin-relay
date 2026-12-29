// The one-job runner a machine runs a connected server's job on, as src/effect/machine-link.ts
// makes, checks and removes it. The GitHub counterpart is src/routing/machine-runner.ts.
import { machineRunnerName } from "@kinhin-relay/machine-protocol";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";
import { startedJobStatus } from "../ingest/jobs.ts";
import { type JobForge, type Route, routeLabel } from "../routing/routing.ts";
import { clientOf } from "./connections.ts";
import { forgeJobRefs } from "./refs.ts";

/** The runner as the machine's MachineLink keeps it, to check on it and remove it. */
export interface SentForgeRunner {
  machineId: string;
  repo: string;
  id: string;
  label: string;
  forge: JobForge;
}

async function clientFor(env: Env, forge: JobForge) {
  const client = await clientOf(env, createDb(env.DB), forge.connectionId);

  if (!client) throw new Error("The job's server is no longer connected");

  return client;
}

/** Registers a one-job runner on the route's label, on the job's own repository. */
export async function mintForgeRunner(env: Env, route: Route, forge: JobForge) {
  const client = await clientFor(env, forge);

  const runner = await client.createRunner(route.repo, {
    name: machineRunnerName(route.machineName, route.id, route.runAttempt),
    label: routeLabel(route.id),
  });

  const { machineId, repo } = route;
  const kept: SentForgeRunner = { machineId, repo, id: runner.id, label: runner.label, forge };

  return { runner, kept };
}

/**
 * Whether a sent job stays with its machine: it started, or it can't be found to move. The server
 * is only asked whether the job is still queued, since a machine that dropped for a moment reports
 * its runner itself once it's back.
 */
export async function forgeJobStays(
  env: Env,
  runner: SentForgeRunner,
  jobId: number | null | undefined,
) {
  if (jobId === undefined || jobId === null) return true;

  const db = createDb(env.DB);

  // Its webhook already said so.
  if (await startedJobStatus(db, jobId)) return true;

  const refs = await forgeJobRefs(db, jobId);

  if (!refs) return true;

  const client = await clientFor(env, runner.forge);

  return !(await client.isQueued({ repo: runner.repo, ...refs, label: runner.label }));
}

export async function removeForgeRunner(env: Env, runner: SentForgeRunner) {
  const client = await clientFor(env, runner.forge);

  await client.removeRunner(runner.repo, runner);
}

/**
 * Removes a runner nothing will use any more. One that can't be removed is only logged: it takes
 * jobs of a single label, which no job will ask for again.
 */
export async function dropDoneRunner(env: Env, runner: SentForgeRunner) {
  try {
    await removeForgeRunner(env, runner);
  } catch (error) {
    log.warn("forge.runner_not_removed", "forge runner not removed", {
      connectionId: runner.forge.connectionId,
      error: errorMessage(error),
    });
  }
}
