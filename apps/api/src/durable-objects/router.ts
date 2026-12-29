import type { TargetPlatform } from "@kinhin-relay/providers";
import { type MachineRunners, type RelayInputs, type RunnerKey } from "@kinhin-relay/runner-order";
import { Recent } from "../recent.ts";
import { type BlacksmithMinutes } from "../providers/minutes/blacksmith-minutes.ts";
import { type ChecklaneMinutes } from "../providers/minutes/checklane-minutes.ts";
import { StartBudget } from "../providers/connections/boat-limits.ts";
import { type GroundboxReading } from "../providers/connections/groundbox-account.ts";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";
import type { SharedTokenAnswer } from "../github/workspace-token.ts";
import { type GitHubRunner, type RunnerScope } from "../github/runners-api.ts";
import { type JobSignal } from "../routing/provider-health.ts";
import { type MachineOutcome, type MachineUnhealthy } from "../routing/machine-health.ts";

/** A machine the Router skips, as the Runners page shows it beside the machine's own name. */
export type UnhealthyMachine = Omit<MachineUnhealthy, "machine">;

import type { RetryPick } from "../routing/retries.ts";
import { log as baseLog, withLogContext } from "../log.ts";
import { traced } from "../tracing.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { DurableStorage } from "../effect/durable-storage.ts";
import { githubRunnerList } from "../effect/router-runners.ts";
import { decide, reroute } from "../effect/router-route.ts";
import type { RerunQueued } from "./router-checks.ts";
import { installationTokenAnswer, RouterHost, type RouterCaches } from "../effect/router.ts";
import { drain, dropWaiting, requeue, requeueSent } from "../effect/router-wait.ts";
import {
  claim,
  claimRunner,
  holds,
  machineFor,
  purge,
  release,
  releaseRunnerJob,
} from "../effect/router-claims.ts";
import {
  clearHealth,
  clearMachineHealth,
  machineHealth,
  machineJobEnded,
  providerMissed,
  providerPicked,
  providerSeen,
  sweepHealth,
  unhealthyTypes,
} from "../effect/router-health.ts";
import { WorkerEnv } from "../effect/worker-env.ts";
import { runInObject } from "./run-effect.ts";
import { type HostedProviderId } from "@kinhin-relay/providers";
import { type GroupAccess } from "../github/github-runners.ts";
import {
  routeIdFromLabels,
  topSkip,
  type JobStarters,
  type QueuedJob,
  type Route,
  type RouteDecision,
  type JobForge,
} from "../routing/routing.ts";
import * as Match from "effect/Match";
import { useStoredGitHubApp } from "../github/stored-app.ts";

// The relay's inputs (RelayInputs): labels a machine must all have (`machine`), the GitHub-hosted
// label (`github`), and each hosted provider's label. Empty: don't use that provider.
export interface PickedJob extends JobStarters, RelayInputs {
  workspaceId: string;
  installationId: number;
  repositoryId: number;
  repo: string;
  runId: number;
  // Public repos never go to a machine: anyone could run code on it with a pull request.
  private: boolean;
  // startedBy, triggeredBy and runAttempt (JobStarters): who started the run and this attempt, and
  // which attempt it is. A machine that's `only_me` takes the job when its owner started the run:
  // on the first attempt, only when its owner started that attempt too (admits).
  // Set when this attempt is an automatic retry (src/routing/retries.ts): where the job failed and where
  // the retry should go.
  retry?: RetryPick | null;
  // An auto relay's size in vCPUs and the provider the Router page put first for the job
  // (src/routing/auto-jobs.ts).
  size?: number;
  first?: RunnerKey | null;
  // A targeted relay's platform and `cpus` input (RouteRequest).
  platform?: TargetPlatform;
  cpus?: number;
  // Set when the repo is on a connected Gitea, Forgejo or GitLab server (src/forges).
  forge?: JobForge;
  // Only this kind of machine may take the job: set on a job that waits for (or is re-run on) a
  // Self-hosted step narrowed to personal or shared runners, so it keeps to that step's machines.
  machineRunners?: MachineRunners;
}

// How long the dashboard reuses an org's (or repo's) runner list (status, busy, labels).
const RUNNER_LIST_TTL_MS = 30_000;

// How long the scan of an account's private repos for runners to add is reused. The Runners page
// and the Add runners dialog share it; the dialog's Rescan reads it fresh.
const FOUND_LIST_TTL_MS = 10 * 60_000;

/** A runner list as GitHub answered it, and when (epoch ms). */
export type RunnerList = { runners: GitHubRunner[]; checkedAt: number };

// One per workspace, addressed by workspace id. Decides where each picked job's run goes and
// keeps the routes it hands out (src/routing/routing.ts), so the job queued on a route's label can find
// its machine.
export class Router extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A one-click deploy keeps its GitHub App in D1 (src/github/stored-app.ts).
    void ctx.blockConcurrencyWhile(() => useStoredGitHubApp(env));
  }

  // Every line says which workspace's Router wrote it: the object is named by the workspace id.
  private get log() {
    return baseLog.with({ workspaceId: this.ctx.id?.name });
  }

  // What GitHub said, kept in memory while the object is awake: runner group access by
  // installation id, each org's or repo's runner list by `<installation>:<scope key>`, and whether
  // a machine owner can read a repo by `<installation>:<repo id>:<owner GitHub id>`. Also each
  // account's provider spend this month by `<installation>:<provider>`, so a burst of jobs doesn't
  // read D1 for every pick.
  private caches: RouterCaches = {
    providerApps: new Recent<number, Option.Option<HostedProviderId[]>>(1_000),
    skipSetting: new Recent<string, boolean>(),
    runnerLists: new Recent<string, RunnerList>(),
    groupAccess: new Recent<number, Map<number, GroupAccess>>(),
    ownerAccess: new Recent<string, boolean>(),
    spend: new Recent<string, { account: string; spentUsd: number }>(),
    freeMinutes: new Recent<string, BlacksmithMinutes>(),
    checklaneMinutes: new Recent<number, ChecklaneMinutes>(),
    boatStarts: new StartBudget(),
    groundbox: new Recent<string, GroundboxReading>(1_000),
  };

  /**
   * The installation's GitHub token, shared by every pick, takeover and machine job of the
   * workspace (src/github/workspace-token.ts). Held in this object's memory, never in storage,
   * and reused until 5 minutes before it expires. A refusal for the App's token limit comes back as
   * an answer, since an error's class doesn't survive the call.
   */
  async installationToken(installationId: number): Promise<SharedTokenAnswer> {
    return runInObject(installationTokenAnswer(installationId).pipe(this.provided()));
  }

  /**
   * An org's (or repo's) self-hosted runners for the dashboard's Runners and Router pages, reused
   * for RUNNER_LIST_TTL_MS so the pages' refreshes don't each ask GitHub, with when GitHub was
   * asked (epoch ms). Null when GitHub can't be asked.
   */
  async githubRunners(
    installationId: number,
    scope: RunnerScope,
    maxAge = RUNNER_LIST_TTL_MS,
  ): Promise<RunnerList | null> {
    const list = githubRunnerList(installationId, scope, maxAge).pipe(Effect.map(Option.getOrNull));

    return runInObject(list.pipe(this.provided()));
  }

  /**
   * The runner lists of several scopes, such as each of an account's private repos, for finding
   * runners to add. Reused for FOUND_LIST_TTL_MS unless `fresh`. Null for a list GitHub refused.
   */
  githubRunnerLists(installationId: number, scopes: RunnerScope[], { fresh = false } = {}) {
    const maxAge = fresh ? 0 : FOUND_LIST_TTL_MS;

    return Promise.all(
      scopes.map(async (scope) => {
        const list = await this.githubRunners(installationId, scope, maxAge);

        return list?.runners ?? null;
      }),
    );
  }

  /**
   * Where the run's next job goes, walking the repository's runner order (src/routing/runner-orders.ts): a machine route's
   * `rr-<id>`, the job's own `github` label, or no runner and the reason. A GitHub step with a
   * minutes limit passes the job on once the job's account nears its included quota.
   */
  async route(job: PickedJob): Promise<RouteDecision> {
    const ids = {
      workspaceId: job.workspaceId,
      installationId: job.installationId,
      repo: job.repo,
      runId: job.runId,
    };

    return withLogContext(ids, () =>
      traced(
        "router.route",
        {
          "kinhin-relay.workspace_id": job.workspaceId,
          "github.installation_id": job.installationId,
          "github.repository": job.repo,
          "github.run_id": job.runId,
          "kinhin-relay.retry": Boolean(job.retry),
        },
        async (span) => {
          const startedAt = Date.now();
          const decision = await this.decide(job);
          logDecision(job, decision, Date.now() - startedAt);
          span.setAttributes({
            "kinhin-relay.skipped": decision.skipped.length,
            "kinhin-relay.own_order": Boolean(decision.ownOrder),
            ...(decision.runner === null
              ? { "kinhin-relay.reason": decision.reason }
              : {
                  "kinhin-relay.runner": decision.runner,
                  "kinhin-relay.step": decision.step,
                  "kinhin-relay.waited": Boolean(decision.waited),
                }),
          });

          return decision;
        },
      ),
    );
  }

  private decide(job: PickedJob): Promise<RouteDecision> {
    return runInObject(decide(job).pipe(this.provided()));
  }

  /** Gives free machine slots to waiting jobs, longest waiting first. */
  async drain(): Promise<void> {
    await runInObject(drain().pipe(this.provided()));
  }

  // What the Effect work (src/effect/router.ts) runs with: the bindings, this object's storage,
  // its logger, its runner lists and its waiting line.
  private provided() {
    return <A, E>(work: Effect.Effect<A, E, WorkerEnv | DurableStorage | RouterHost>) =>
      work.pipe(
        Effect.provideService(WorkerEnv, this.env),
        Effect.provideService(DurableStorage, this.ctx.storage),
        Effect.provideService(RouterHost, {
          log: this.log,
          workspaceId: Option.fromNullishOr(this.ctx.id?.name),
          caches: this.caches,
          exclusive: (run) => this.ctx.blockConcurrencyWhile(run),
        }),
      );
  }

  /** Puts a claimed job back in line when its machine went offline before the job reached it. */
  async requeue(routeId: string): Promise<void> {
    await runInObject(requeue(routeId).pipe(this.provided()));
  }

  /** Puts a job back in line when it was sent to a machine but never started there. */
  async requeueSent(routeId: string, jobId: number, machineId: string): Promise<void> {
    await runInObject(requeueSent(routeId, jobId, machineId).pipe(this.provided()));
  }

  async alarm() {
    await this.drain();
  }

  /** Drops a waiting job that ended before any machine took it, such as a cancelled run. */
  async dropWaiting(routeId: string, job: QueuedJob): Promise<void> {
    await runInObject(dropWaiting(routeId, job).pipe(this.provided()));
  }

  /** A job of the repo waited on the provider with no runner and was taken over. */
  async providerMissed(key: HostedProviderId, repositoryId: number): Promise<void> {
    await runInObject(providerMissed(key, repositoryId).pipe(this.provided()));
  }

  /** A runner picked up a job of the repo on the provider: it can see the repo again. */
  async providerPicked(key: HostedProviderId, repositoryId: number): Promise<void> {
    await runInObject(providerPicked(key, repositoryId).pipe(this.provided()));
  }

  /** Whether the provider picked up a job of the repo within SEEN_TTL_MS, so it can see it. */
  providerSeen(key: HostedProviderId, repositoryId: number): Promise<boolean> {
    return runInObject(providerSeen(key, repositoryId).pipe(this.provided()));
  }

  /** The 15-minute sweep's recent jobs on hosted provider labels (sweepProviderHealth). */
  async updateHealth(jobs: JobSignal[], now: number): Promise<void> {
    await runInObject(sweepHealth(jobs, now).pipe(this.provided()));
  }

  /** The runner types the Router skips now, for the Router page. */
  unhealthy() {
    return runInObject(unhealthyTypes().pipe(this.provided()));
  }

  /** "Try again now": clears a runner type, so jobs go to it again. */
  async clearHealth(key: string, label: string): Promise<void> {
    await runInObject(clearHealth(key, label).pipe(this.provided()));
  }

  // Every machine failing jobs in setup or skipped for it, by machine id.
  private machineHealth() {
    return runInObject(machineHealth().pipe(this.provided()));
  }

  /**
   * A job of this workspace finished on a machine: one that got past setup clears the machine, one
   * that failed in setup (or with a full disk) counts toward skipping it.
   */
  async machineJobEnded(machineId: string, outcome: MachineOutcome): Promise<void> {
    await runInObject(machineJobEnded(machineId, outcome).pipe(this.provided()));
  }

  /** The machines the Router skips now, by machine id, for the Runners page. */
  async unhealthyMachines(): Promise<Record<string, UnhealthyMachine>> {
    const skipped: Record<string, UnhealthyMachine> = {};

    for (const [machineId, { trippedAt, cause, failures, retryAt }] of await this.machineHealth())
      if (trippedAt !== null) skipped[machineId] = { cause, failures, retryAt };

    return skipped;
  }

  /**
   * "Try again now": the machine's next job goes as its trial, without waiting for the timer. It
   * stays listed until a job gets past setup there.
   */
  async clearMachineHealth(machineId: string): Promise<void> {
    await runInObject(clearMachineHealth(machineId).pipe(this.provided()));
  }

  /** Claims the route a pick made to a runner added from GitHub (src/effect/router-claims.ts). */
  claimRunner(machineId: string, job: QueuedJob): Promise<Route | null> {
    return runInObject(
      claimRunner(machineId, job).pipe(Effect.map(Option.getOrNull), this.provided()),
    );
  }

  /** Ends the route a job on an added runner claimed; the machine id when a route matched. */
  releaseRunnerJob(machineId: string, job: QueuedJob): Promise<string | null> {
    const released = releaseRunnerJob(machineId, job).pipe(Effect.map(Option.getOrNull));

    return runInObject(released.pipe(this.provided()));
  }

  /** The route a queued `rr-<id>` job may run on, "waiting" while it waits in line, or null. */
  claim(routeId: string, job: QueuedJob): Promise<Route | "waiting" | null> {
    return runInObject(claim(routeId, job).pipe(Effect.map(Option.getOrNull), this.provided()));
  }

  /**
   * Routes a re-run job again on its old `rr-<id>` label. "Re-run failed jobs" doesn't re-run the
   * relay, so the job comes back on the label the earlier attempt's pick answered, whose route is
   * done or expired. When that pick was this run's (earlierPick), the route is made again under the
   * same id for this job, with that pick's inputs and this attempt's starters: the machine it ran
   * on if that one is free, else any machine the relay's labels and sharing allow. Returns the
   * claimed route, "waiting" when every machine that fits is full, offline or paused (it waits in
   * line like a new pick, and drain ends it if none comes back), or null when the label wasn't this
   * run's pick, no machine's labels and sharing allow the job, or another job of this attempt
   * already did.
   */
  reroute(routeId: string, queued: RerunQueued): Promise<Route | "waiting" | null> {
    return runInObject(
      reroute(routeId, queued).pipe(Effect.map(Option.getOrNull), this.provided()),
    );
  }

  /** The machine a route sent `job` to, without claiming anything, for the Activity page. */
  machineFor(routeId: string, job: QueuedJob): Promise<string | null> {
    return runInObject(
      machineFor(routeId, job).pipe(Effect.map(Option.getOrNull), this.provided()),
    );
  }

  /** Whether the Router still has `job` in hand on its `rr-<routeId>` label. */
  holds(routeId: string, job: QueuedJob): Promise<boolean> {
    return runInObject(holds(routeId, job).pipe(this.provided()));
  }

  /** Stops a route holding its machine, answering the job the route was claimed by. */
  release(routeId: string): Promise<number | undefined> {
    return runInObject(release(routeId).pipe(Effect.map(Option.getOrUndefined), this.provided()));
  }

  /** Wipes every route kept for the workspace (operator deletes). */
  async purge(): Promise<void> {
    await runInObject(purge().pipe(this.provided()));
  }
}

/**
 * The `routing.decision` line: one per routing decision, the wide event routing dashboards count.
 * `result` is `routed`, `waiting` (every machine that fits is full, so the job waits for a slot)
 * or `no_runner`; `reason` is the skip that mattered most when it didn't route; `step` is the
 * runner order's step that took it.
 */
function logDecision(job: PickedJob, decision: RouteDecision, decideMs: number) {
  const routed = decision.runner !== null;
  const result = !routed ? "no_runner" : decision.waited ? "waiting" : "routed";
  const step = routed ? decision.step : undefined;

  const fields = {
    result,
    step,
    runnerKind:
      step === undefined ? undefined : step === "machine" || step === "github" ? step : "provider",
    // A machine route's label is per route; other runners' labels are worth grouping by.
    runner: routed && step !== "machine" ? decision.runner : undefined,
    routeId:
      routed && step === "machine"
        ? (routeIdFromLabels([decision.runner]) ?? undefined)
        : undefined,
    // A waiting job's machines are full; waitingDecision drops that skip from the list.
    reason: Match.value(result).pipe(
      Match.when("waiting", () => "machine_full"),
      Match.when("no_runner", () => topSkip(decision.skipped)?.reason ?? "not_configured"),
      Match.orElse(() => undefined),
    ),
    skipped: decision.skipped.map(({ key, reason }) => `${key}:${reason}`),
    ownOrder: Boolean(decision.ownOrder),
    retry: Boolean(job.retry),
    private: job.private,
    size: job.size,
    runAttempt: job.runAttempt,
    decideMs,
  };

  if (result === "no_runner") baseLog.warn("routing.decision", "no runner for the job", fields);
  else baseLog.info("routing.decision", `job ${result}`, fields);
}
