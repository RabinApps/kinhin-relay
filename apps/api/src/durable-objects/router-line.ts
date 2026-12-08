import type { QueueEntry } from "@kinhin-relay/machine-protocol";
import type { Route, Waiting } from "../routing/routing.ts";
import type { PickedJob } from "./router.ts";

// Each route a pick answered, by its id.
export const ROUTE_KEY = "route:";

// Jobs waiting for a machine slot (Router.wait), by the route id their pick answered.
export const WAIT_KEY = "wait:";

export interface WaitingJob extends Waiting {
  job: PickedJob;
  // How many times the job went back in line after a machine didn't start it (requeueSent).
  requeues?: number;
  // The machine it was last sent to, tried last.
  avoid?: string;
  // Since when no machine that could take it has been online (drain).
  noMachineSince?: number;
  // The job's name and workflow once its `queued` webhook said which job it is, for the queue its
  // machines show (tellWaiting).
  name?: string;
  workflow?: string;
}

// A route as the Router keeps it. A route to a connected machine keeps the job its pick was for,
// so the job can go back in line if it never starts on the machine (requeue, requeueSent).
export interface StoredRoute extends Route {
  job?: PickedJob;
  requeues?: number;
}

// Each hosted provider runner type's health (src/routing/provider-health.ts), by healthId.
export const HEALTH_KEY = "health:";

// Each hosted provider that missed a job of a repo (src/routing/provider-takeover.ts), by missId.
export const MISS_KEY = "miss:";
export const SEEN_KEY = "seen:";

// Each machine whose jobs keep failing in setup (src/routing/machine-health.ts), by machine id.
export const MACHINE_HEALTH_KEY = "machine-health:";

// How long a pick reuses an account's provider spend for spend limits, and the workspace's
// skip-unhealthy setting.
export const SPEND_TTL_MS = 60_000;

// Which waiting jobs each machine was last told wait on it (tellWaiting): the jobs, or a count
// from before the Router said which.
export const WAITING_TOLD_KEY = "waiting-told";

export interface WaitingTold {
  workspaceId: string;
  machines: Record<string, QueueEntry[] | number>;
}

// How often the Router looks for a free slot while jobs wait. A machine finishing a job also
// wakes it (release).
export const WAIT_POLL_MS = 10_000;

// Which machines a waiting job can use, as far as its line order goes: the same labels, repo and
// starters fit the same machines.
export function wantsKey(job: PickedJob): string {
  return JSON.stringify([
    job.machineRunners,
    job.machine,
    job.cpus,
    job.repositoryId,
    job.startedBy?.id,
    job.triggeredBy?.id,
  ]);
}

// A route's job as a waiting entry, keeping its place in line and how often it was requeued.
export function waitingFrom(route: StoredRoute, job: PickedJob): WaitingJob {
  return {
    id: route.id,
    queuedAt: route.createdAt,
    repositoryId: route.repositoryId,
    runId: route.runId,
    ...(route.jobId !== undefined && { jobId: route.jobId }),
    ...(route.runAttempt !== undefined && { runAttempt: route.runAttempt }),
    job,
    ...(route.requeues && { requeues: route.requeues }),
  };
}
