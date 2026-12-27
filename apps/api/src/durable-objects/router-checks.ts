import { eq } from "drizzle-orm";
import type { HostedProviderId } from "@kinhin-relay/providers";
import { type ProviderAccess } from "@kinhin-relay/activity";
import {
  type MachineRunners,
  orderMachineRunners,
  preferFirst,
  type RunnerOrder,
} from "@kinhin-relay/runner-order";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { accountUsage } from "../providers/minutes/actions-billing.ts";
import { accountSpend } from "../providers/prices/provider-spend.ts";
import { blacksmithMinutes } from "../providers/minutes/blacksmith-minutes.ts";
import { checklaneMinutes } from "../providers/minutes/checklane-minutes.ts";
import { readBoatStarts } from "../providers/connections/boat-limits.ts";
import {
  ACCOUNT_TTL_MS,
  groundboxHeld,
  groundboxMinutes,
  readGroundboxAccount,
} from "../providers/connections/groundbox-account.ts";
import { healthId } from "../routing/provider-health.ts";
import { earlierPick, jobKey } from "../routing/route-decisions.ts";
import { resolveRunnerOrder } from "../routing/runner-orders.ts";
import { runStartersForJobs } from "../ingest/job-starters.ts";
import { forgeOfRepo } from "../forges/refs.ts";
import { findRepo } from "../github/repositories.ts";
import { log as baseLog } from "../log.ts";
import {
  decideRoute,
  type MachinePick,
  type QueuedJob,
  type Rerun,
  retryOrder,
  routeLabel,
  type Unhealthy,
} from "../routing/routing.ts";
import type { RouterCaches } from "../effect/router.ts";
import type { PickedJob } from "./router.ts";
import { SPEND_TTL_MS } from "./router-line.ts";
import * as Match from "effect/Match";

/** The workspace's settings and GitHub account a route needs. */
export async function routeWorkspace(db: Db, workspaceId: string) {
  const [workspace] = await db
    .select({
      skipUnhealthy: schema.workspace.skipUnhealthyRunners,
      accountType: schema.githubInstallation.accountType,
      accountLogin: schema.githubInstallation.accountLogin,
    })
    .from(schema.workspace)
    .leftJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);

  return workspace;
}

type RouteWorkspace = Awaited<ReturnType<typeof routeWorkspace>>;

/** What the runner order walk asks of the Router, each as its Effect work run as a promise. */
export interface RouteAsks {
  pickMachine(ignoreHealth: boolean, runners: MachineRunners | undefined): Promise<MachinePick>;
  checkHealth(id: string): Promise<Unhealthy | null>;
  checkAccess(
    key: HostedProviderId,
    accountType: string | null,
    accountLogin: string | null,
  ): Promise<ProviderAccess | null>;
}

/**
 * Walks the runner order for one job (decideRoute), with the checks it makes: the account's
 * GitHub minutes, each runner type's health, provider spend, free minutes, Boat's starts,
 * Groundbox's holds and each hosted provider's access to the repo. Also returns the full machines
 * the Self-hosted steps found, if the walk got that far, to tell them when a later step takes it.
 */
export async function walkOrder(
  env: Env,
  db: Db,
  job: PickedJob,
  order: RunnerOrder,
  workspace: RouteWorkspace,
  caches: RouterCaches,
  asks: RouteAsks,
) {
  const spilled: string[] = [];

  // One Groundbox reading per workspace a minute; a failed read is tried again next job.
  const groundboxAccount = () =>
    caches.groundbox.get(
      job.workspaceId,
      ACCOUNT_TTL_MS,
      () => readGroundboxAccount(env, db, job.workspaceId),
      (reading) => reading.ok || reading.reason !== "read_failed",
    );

  const walked = await decideRoute(
    retryOrder(preferFirst(order, job.first), job.retry),
    // Some hosted providers only serve organizations (SKIPS_PERSONAL_ACCOUNTS).
    { ...job, personal: workspace?.accountType === "User" },
    // Off: machines that keep failing jobs in setup still take them.
    async (ignoreHealth, runners) => {
      const pick = await asks.pickMachine(
        Boolean(ignoreHealth) || workspace?.skipUnhealthy === false,
        runners,
      );

      if (pick instanceof Object && "full" in pick && pick.machineIds)
        spilled.push(...pick.machineIds);

      return pick;
    },
    // The job's own account: each GitHub account has its own quota, never pooled (#117).
    // Another forge's own runners cost no GitHub minutes.
    async () => (job.forge ? null : accountUsage(db, job.installationId)),
    // Off: every hosted step takes its jobs, however they've been going.
    workspace?.skipUnhealthy === false
      ? undefined
      : (key, label) => asks.checkHealth(healthId(key, label)),
    // Also per account: a provider bills each GitHub org on its own.
    // Spend only grows as jobs finish, and a limit is a soft cap, so a minute-old read will do.
    (key) =>
      caches.spend.get(`${job.installationId}:${key}`, SPEND_TTL_MS, () =>
        accountSpend(db, job.installationId, key),
      ),
    // Blacksmith's count only changes when the hourly sync lands; Groundbox's is read live.
    // Checklane's is the job's own account's, from its spend, which a minute-old read covers.
    async (key) =>
      Match.value(key).pipe(
        Match.when("groundbox", async () => groundboxMinutes(await groundboxAccount())),
        Match.when("checklane", () =>
          caches.checklaneMinutes.get(job.installationId, SPEND_TTL_MS, () =>
            checklaneMinutes(db, job.installationId),
          ),
        ),
        Match.orElse(() =>
          caches.freeMinutes.get(job.workspaceId, SPEND_TTL_MS, () =>
            blacksmithMinutes(db, job.workspaceId),
          ),
        ),
      ),
    // Only Boat's plans cap job starts, and only its connection can say how many are left.
    async (key) =>
      key === "boat"
        ? caches.boatStarts.check(() => readBoatStarts(env, db, job.workspaceId))
        : null,
    // Only Groundbox's connection says when it would hold a job.
    async (key) => (key === "groundbox" ? groundboxHeld(await groundboxAccount()) : null),
    (key) => asks.checkAccess(key, workspace?.accountType ?? null, workspace?.accountLogin ?? null),
  );

  return { walked, spilled };
}

/** A queued re-run job and what it needs to be routed again. */
export type RerunQueued = QueuedJob & {
  runAttempt: number;
  workspaceId: string;
  installationId: number;
  repo: string;
};

/**
 * The job a re-run on an old `rr-<id>` label stands for, rebuilt from the earlier pick that
 * answered that label: its inputs, and this attempt's starters. Null when the label wasn't this
 * run's pick, or the repo is gone.
 */
export async function rerunJob(
  db: Db,
  routeId: string,
  queued: RerunQueued,
): Promise<{ job: PickedJob; rerun: Rerun } | null> {
  const { runAttempt, installationId, repo: fullName } = queued;
  const key = { repositoryId: queued.repositoryId, runId: queued.runId, runAttempt };

  const [pick, repo, { order }, forge] = await Promise.all([
    earlierPick(db, { ...key, label: routeLabel(routeId) }),
    findRepo(db, installationId, fullName),
    resolveRunnerOrder(db, queued.workspaceId, queued.repositoryId),
    forgeOfRepo(db, queued.repositoryId),
  ]);

  if (!pick || !repo) return null;
  // A re-run keeps to the kind of machine the order takes now, when it takes only one.
  const machineRunners = orderMachineRunners(order);
  const rerun: Rerun = { routeId, jobId: queued.jobId, ...key, pickedAttempt: pick.runAttempt };
  // Sharing only needs who started the run, which the pick knows: `only_me` takes any re-run of
  // its owner's run, whoever re-ran it (admits). Who re-ran it is known only once this attempt's
  // workflow_run arrives, which can come after the `queued` webhook; until then it's null.
  const starters = await runStartersForJobs(db, [key], new Map([[jobKey(key), pick]]), jobKey);

  const job: PickedJob = {
    workspaceId: queued.workspaceId,
    installationId,
    repositoryId: repo.id,
    repo: fullName,
    runId: queued.runId,
    private: repo.private,
    ...pick.inputs,
    startedBy: pick.startedBy,
    triggeredBy: starters.get(jobKey(key))?.triggeredBy ?? null,
    runAttempt,
    ...(machineRunners && { machineRunners }),
    ...(forge && { forge }),
  };

  return { job, rerun };
}

/**
 * What a re-run's pick means: `wait` when every machine that fits is full, or offline or paused
 * (one may be back soon: a deploy drops every machine's socket for a moment), `none` when no
 * machine can take it, else `routed`.
 */
export function rerunOutcome(answered: MachinePick) {
  if (!(answered instanceof Object))
    return answered === null ? ("none" as const) : ("routed" as const);

  return "full" in answered || "offline" in answered || "rateLimited" in answered
    ? ("wait" as const)
    : ("none" as const);
}

/** The `routing.decision` line for a re-run on its old label. */
export function logRerun(
  result: "routed" | "waiting" | "no_runner",
  {
    job,
    queued,
    routeId,
    startedAt,
  }: {
    job: PickedJob;
    queued: RerunQueued;
    routeId: string;
    startedAt: number;
  },
) {
  baseLog[result === "no_runner" ? "warn" : "info"]("routing.decision", `re-run ${result}`, {
    workspaceId: job.workspaceId,
    installationId: queued.installationId,
    repo: queued.repo,
    runId: queued.runId,
    jobId: queued.jobId,
    runAttempt: queued.runAttempt,
    rerun: true,
    result,
    step: "machine",
    runnerKind: "machine",
    routeId,
    reason: result === "routed" ? undefined : "no_machine",
    private: job.private,
    decideMs: Date.now() - startedAt,
  });
}
