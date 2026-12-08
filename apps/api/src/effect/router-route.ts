import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { createDb } from "../db/index.ts";
import {
  logRerun,
  type RerunQueued,
  rerunJob,
  rerunOutcome,
  type RouteAsks,
  routeWorkspace,
  walkOrder,
} from "../durable-objects/router-checks.ts";
import {
  ROUTE_KEY,
  WAIT_KEY,
  WAIT_POLL_MS,
  type WaitingJob,
} from "../durable-objects/router-line.ts";
import { exclusively, promiser } from "../durable-objects/router-lock.ts";
import type { PickedJob } from "../durable-objects/router.ts";
import type { Env } from "../env.ts";
import { resolveRunnerOrder } from "../routing/runner-orders.ts";
import {
  mayReroute,
  type Rerun,
  type Route,
  type RouteDecision,
  waitsForMachine,
} from "../routing/routing.ts";
import { call } from "./call.ts";
import { type DurableStorage, store, stored } from "./durable-storage.ts";
import { RouterHost } from "./router.ts";
import { liveRoutes, wakeIn } from "./router-routes.ts";
import { checkAccess, checkHealth, skipsUnhealthy } from "./router-health.ts";
import { pickMachine } from "./router-pick.ts";
import { drain, enqueue, tellSpilled } from "./router-wait.ts";
import { WorkerEnv } from "./worker-env.ts";

type RouterContext = WorkerEnv | DurableStorage | RouterHost;

function tookBoat(decision: RouteDecision) {
  return decision.runner !== null && decision.step === "boat";
}

/**
 * Where the run's next job goes, walking the repository's runner order (src/routing/runner-orders.ts):
 * a machine route's `rr-<id>`, the job's own `github` label, or no runner and the reason. A
 * GitHub step with a minutes limit passes the job on once the job's account nears its included
 * quota. When every machine that fits is full and nothing else takes it, the job waits in line.
 */
export const decide = Effect.fn("router.decide")(function* (job: PickedJob) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;
  const db = createDb(env.DB);
  const run = yield* promiser<RouterContext>();

  const [workspace, { order, scope }] = yield* Effect.all(
    [
      call(() => routeWorkspace(db, job.workspaceId)),
      call(() => resolveRunnerOrder(db, job.workspaceId, job.repositoryId)),
      // Jobs already waiting get a free slot before this one can.
      drain(),
    ],
    { concurrency: "unbounded" },
  );

  const asks: RouteAsks = {
    pickMachine: (ignoreHealth, runners) => run(pickMachine(job, { ignoreHealth, runners })),
    checkHealth: (id) => run(checkHealth(id).pipe(Effect.map(Option.getOrNull))),
    checkAccess: (key, accountType, accountLogin) =>
      run(checkAccess(key, job, accountType, accountLogin).pipe(Effect.map(Option.getOrNull))),
  };

  const { walked, spilled } = yield* call(() =>
    walkOrder(env, db, job, order, workspace, host.caches, asks),
  );

  const decision: RouteDecision = { ...walked, ...(scope === "repository" && { ownOrder: true }) };

  Option.map(Option.liftPredicate(decision, tookBoat), () => host.caches.boatStarts.took());

  const spills = Effect.succeed(decision.runner !== null && spilled.length > 0);

  const told = tellSpilled(spilled).pipe(
    Effect.when(spills),
    Effect.map(() => decision),
  );

  return yield* Match.value(decision).pipe(
    Match.when(waitsForMachine, (waiting) => enqueue(job, waiting)),
    Match.orElse(() => told),
  );
});

// Puts a re-run that found its machines full, offline or paused in line on its label, checked
// again under the lock: another job of this attempt may have taken the route since.
const waitRerun = Effect.fnUntraced(function* (waiting: WaitingJob, rerun: Rerun) {
  const lined = exclusively(
    Effect.gen(function* () {
      const routes = yield* liveRoutes(Date.now());
      const prior = routes.find((route) => route.id === rerun.routeId);
      const may = mayReroute(prior, rerun);
      const allowed = Effect.succeed(may);

      yield* store({ [WAIT_KEY + rerun.routeId]: waiting }).pipe(Effect.when(allowed));

      return may;
    }),
  );

  const queued = yield* lined;
  const inLine = Effect.succeed(queued);

  yield* wakeIn(WAIT_POLL_MS).pipe(Effect.when(inLine));

  return queued;
});

// Routes a re-run the Router may take again: its pick, and the wait or route it led to.
const rerouteNow = Effect.fnUntraced(function* (
  routeId: string,
  queued: RerunQueued,
  { job, rerun }: { job: PickedJob; rerun: Rerun },
) {
  const startedAt = Date.now();
  const skips = yield* skipsUnhealthy(job.workspaceId);
  const answered = yield* pickMachine(job, { rerun, ignoreHealth: !skips });
  const said = { job, queued, routeId, startedAt };

  const waiting: WaitingJob = {
    id: routeId,
    queuedAt: Date.now(),
    repositoryId: queued.repositoryId,
    runId: queued.runId,
    jobId: queued.jobId,
    runAttempt: queued.runAttempt,
    job,
  };

  function inLineNow(): Route | "waiting" {
    logRerun("waiting", said);

    return "waiting";
  }

  // Waiting is only logged once the job is in line.
  function lined(inLine: boolean) {
    return Option.map(Option.liftPredicate(inLine, Boolean), inLineNow);
  }

  function none(): Option.Option<Route | "waiting"> {
    logRerun("no_runner", said);

    return Option.none();
  }

  function routed(route: Route | undefined): Option.Option<Route | "waiting"> {
    logRerun("routed", said);

    return Option.fromNullishOr(route);
  }

  const waitOutcome = waitRerun(waiting, rerun).pipe(Effect.map(lined));
  const routeOutcome = stored<Route>(ROUTE_KEY + routeId).pipe(Effect.map(routed));

  return yield* Match.value(rerunOutcome(answered)).pipe(
    Match.when("wait", () => waitOutcome),
    Match.when("none", () => Effect.succeed(none())),
    Match.orElse(() => routeOutcome),
  );
});

// Routes a re-run again once its old pick is found, unless a job of this attempt (or a later
// one) already holds the route.
const rerouteFound = Effect.fnUntraced(function* (
  routeId: string,
  queued: RerunQueued,
  found: { job: PickedJob; rerun: Rerun },
) {
  const prior = yield* stored<Route>(ROUTE_KEY + routeId);

  return yield* Match.value(mayReroute(prior, found.rerun)).pipe(
    Match.when(false, () => Effect.succeed(Option.none<Route | "waiting">())),
    Match.orElse(() => rerouteNow(routeId, queued, found)),
  );
});

/**
 * Routes a re-run job again on its old `rr-<id>` label. "Re-run failed jobs" doesn't re-run the
 * relay, so the job comes back on the label the earlier attempt's pick answered, whose route is
 * done or expired. When that pick was this run's (earlierPick), the route is made again under the
 * same id for this job, with that pick's inputs and this attempt's starters: the machine it ran
 * on if that one is free, else any machine the relay's labels and sharing allow. Returns the
 * claimed route, "waiting" when every machine that fits is full, offline or paused (it waits in
 * line like a new pick, and drain ends it if none comes back), or none when the label wasn't this
 * run's pick, no machine's labels and sharing allow the job, or another job of this attempt
 * already did.
 */
export const reroute = Effect.fn("router.reroute")(function* (
  routeId: string,
  queued: RerunQueued,
) {
  const env: Env = yield* WorkerEnv;
  const db = createDb(env.DB);
  const rebuilt = call(() => rerunJob(db, routeId, queued)).pipe(Effect.map(Option.fromNullishOr));
  const again = (found: { job: PickedJob; rerun: Rerun }) => rerouteFound(routeId, queued, found);

  const rerouted = rebuilt.pipe(
    Effect.flatMap((found) => Effect.transposeOption(Option.map(found, again))),
  );

  const flattened = rerouted.pipe(Effect.map(Option.flatten));

  return yield* Match.value(queued.runAttempt > 1).pipe(
    Match.when(false, () => Effect.succeed(Option.none<Route | "waiting">())),
    Match.orElse(() => flattened),
  );
});
