import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { createDb } from "../db/index.ts";
import {
  ROUTE_KEY,
  WAIT_KEY,
  type StoredRoute,
  type WaitingJob,
} from "../durable-objects/router-line.ts";
import type { Env } from "../env.ts";
import { jobName } from "../reports/run-job.ts";
import { canClaim, ROUTE_TTL_MS, type QueuedJob, type Route } from "../routing/routing.ts";
import { call } from "./call.ts";
import { anyUnder, forgetEverything, store, stored } from "./durable-storage.ts";
import { exclusively } from "../durable-objects/router-lock.ts";
import { liveRoutes, wakeIn } from "./router-routes.ts";
import { drain } from "./router-wait.ts";
import { WorkerEnv } from "./worker-env.ts";

// The job's own claim first (a redelivery), then the oldest open route.
function claimOrder(job: QueuedJob) {
  return (a: Route, b: Route) =>
    Number(b.jobId === job.jobId) - Number(a.jobId === job.jobId) || a.createdAt - b.createdAt;
}

/**
 * Claims the route a pick made to a runner added from GitHub, for the `queued` job that carries
 * the runner's label: same machine, repo and run, not yet claimed by another job. Nothing is
 * minted; GitHub delivers the job to the runner. None when no route fits (the label was used by
 * hand, or the route expired). A redelivery returns the same route.
 */
export const claimRunner = Effect.fn("router.claim_runner")(function* (
  machineId: string,
  job: QueuedJob,
) {
  const routes = yield* liveRoutes(Date.now());

  const open = routes
    .filter(
      (route) => route.machineId === machineId && route.state !== "done" && canClaim(route, job),
    )
    .sort(claimOrder(job));

  const claimed = Option.map(Option.fromNullishOr(open[0]), (route): Route => ({
    ...route,
    jobId: job.jobId,
    state: "dispatched",
  }));

  yield* Effect.transposeOption(
    Option.map(claimed, (route) => store({ [ROUTE_KEY + route.id]: route })),
  );

  return claimed;
});

/**
 * Ends the route a job on an added runner claimed, once GitHub says the job started (or
 * finished): the runner's own busy status covers it from then on. The machine id when a route
 * matched, for the Activity page.
 */
export const releaseRunnerJob = Effect.fn("router.release_runner_job")(function* (
  machineId: string,
  job: QueuedJob,
) {
  const routes = yield* liveRoutes(Date.now());

  const route = Option.fromNullishOr(
    routes.find((found) => found.machineId === machineId && found.jobId === job.jobId),
  );

  const ending = Option.filter(route, (found) => found.state !== "done");

  yield* Effect.transposeOption(
    Option.map(ending, (found) => store({ [ROUTE_KEY + found.id]: { ...found, state: "done" } })),
  );

  return Option.map(route, () => machineId);
});

// Notes which job a waiting route's label went to, under the lock (reserve takes it too), so a
// machine taking the job meanwhile can't miss which job it is.
const noteWaiting = Effect.fnUntraced(function* (
  routeId: string,
  job: QueuedJob,
  named: { name: string; workflow?: string } | undefined,
) {
  const key = WAIT_KEY + routeId;
  const waiting = Option.fromNullishOr(yield* stored<WaitingJob>(key));
  const theirs = Option.filter(waiting, (entry) => canClaim(entry, job));

  yield* Effect.transposeOption(
    Option.map(theirs, (entry) => store({ [key]: { ...entry, ...named, jobId: job.jobId } })),
  );

  return Match.value({ waiting: Option.isSome(waiting), theirs: Option.isSome(theirs) }).pipe(
    Match.when({ waiting: false }, (): ClaimedWaiting => "not_waiting"),
    Match.when({ theirs: false }, (): ClaimedWaiting => "refused"),
    Match.orElse((): ClaimedWaiting => "waiting"),
  );
});

type ClaimedWaiting = "not_waiting" | "refused" | "waiting";

// Whether `routeId` is a job waiting for a machine, and if so whether `job` may take its label.
const claimWaiting = Effect.fnUntraced(function* (routeId: string, job: QueuedJob) {
  const env: Env = yield* WorkerEnv;
  const waits = Option.isSome(Option.fromNullishOr(yield* stored<WaitingJob>(WAIT_KEY + routeId)));

  // Outside the lock: the name only labels the job in its machines' queue.
  const named = call(() => jobName(createDb(env.DB), job.jobId)).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );

  const noted = named.pipe(Effect.flatMap((name) => exclusively(noteWaiting(routeId, job, name))));

  return yield* Match.value(waits).pipe(
    Match.when(false, () => Effect.succeed<ClaimedWaiting>("not_waiting")),
    Match.orElse(() => noted),
  );
});

// The live route a job may claim, by its id.
const claimable = Effect.fnUntraced(function* (routeId: string, job: QueuedJob) {
  const route = Option.fromNullishOr(yield* stored<Route>(ROUTE_KEY + routeId));
  const now = Date.now();

  // A route to an added GitHub runner is claimed by the runner's own label (claimRunner).
  return Option.filter(
    route,
    (found) =>
      found.state !== "done" &&
      now - found.createdAt <= ROUTE_TTL_MS &&
      !found.routingLabel &&
      canClaim(found, job),
  );
});

const claimRoute = Effect.fnUntraced(function* (routeId: string, job: QueuedJob) {
  const route = yield* claimable(routeId, job);

  const claimed = Option.map(route, (found): Route => ({
    ...found,
    jobId: job.jobId,
    state: Match.value(found.state).pipe(
      Match.when("reserved", (): Route["state"] => "dispatched"),
      Match.orElse((state) => state),
    ),
  }));

  yield* Effect.transposeOption(
    Option.map(claimed, (found) => store({ [ROUTE_KEY + routeId]: found })),
  );

  return Option.map(claimed, (found): Route | "waiting" => found);
});

/**
 * The route a queued `rr-<id>` job may run on, or none when the label is unknown, expired, or
 * belongs to another repo, run or job, or once the machine has taken the job. Claiming again with
 * the same job returns the route again, so a redelivered webhook can retry the hand-off.
 */
export const claim = Effect.fn("router.claim")(function* (routeId: string, job: QueuedJob) {
  // A job still waiting for a machine: drain sends it once a machine takes it.
  const waited = yield* claimWaiting(routeId, job);

  const drained = drain().pipe(Effect.map(() => Option.some<Route | "waiting">("waiting")));

  return yield* Match.value(waited).pipe(
    Match.when("refused", () => Effect.succeed(Option.none<Route | "waiting">())),
    Match.when("waiting", () => drained),
    Match.orElse(() => claimRoute(routeId, job)),
  );
});

/**
 * The machine a route sent `job` to, without claiming anything: for the Activity page, when a
 * job's later webhooks arrive before (or without) its `queued` one. None when the route is
 * unknown, expired, or belongs to another repo, run or job.
 */
export const machineFor = Effect.fn("router.machine_for")(function* (
  routeId: string,
  job: QueuedJob,
) {
  const route = Option.fromNullishOr(yield* stored<Route>(ROUTE_KEY + routeId));
  const now = Date.now();

  return route.pipe(
    Option.filter((found) => now - found.createdAt <= ROUTE_TTL_MS && canClaim(found, job)),
    Option.map((found) => found.machineId),
  );
});

/**
 * Whether the Router still has `job` in hand on its `rr-<routeId>` label, for the orphaned job
 * sweep (src/routing/orphaned-jobs.ts): it waits in line for a machine slot (full machines are not
 * stuck), or a live route was claimed by it or can still be. Reads storage only.
 */
export const holds = Effect.fn("router.holds")(function* (routeId: string, job: QueuedJob) {
  const now = Date.now();
  const waiting = Option.fromNullishOr(yield* stored<WaitingJob>(WAIT_KEY + routeId));
  const route = Option.fromNullishOr(yield* stored<Route>(ROUTE_KEY + routeId));

  const waits = Option.exists(
    waiting,
    (entry) => now - entry.queuedAt <= ROUTE_TTL_MS && canClaim(entry, job),
  );

  const routed = Option.exists(
    route,
    (found) =>
      found.state !== "done" && now - found.createdAt <= ROUTE_TTL_MS && canClaim(found, job),
  );

  return waits || routed;
});

/**
 * Stops a route holding its machine. MachineLink calls this when the machine reports in, and
 * gets back the job the route was claimed by.
 */
export const release = Effect.fn("router.release")(function* (routeId: string) {
  const key = ROUTE_KEY + routeId;
  const route = Option.fromNullishOr(yield* stored<StoredRoute>(key));
  const ending = Option.filter(route, (found) => found.state !== "done");

  yield* Effect.transposeOption(
    Option.map(ending, (found) => store({ [key]: { ...found, state: "done" } })),
  );

  // A job ending may free a slot for one that waits.
  const anyWaiting = anyUnder(WAIT_KEY);

  yield* wakeIn(1_000).pipe(Effect.when(anyWaiting));

  return Option.flatMap(route, (found) => Option.fromNullishOr(found.jobId));
});

/**
 * Wipes every route kept for the workspace. Operator deletes call this
 * (src/operator/admin-delete.ts): expired routes are only dropped when the Router is called
 * again, which a deleted workspace's never is.
 */
export const purge = Effect.fn("router.purge")(function* () {
  yield* forgetEverything();
});
