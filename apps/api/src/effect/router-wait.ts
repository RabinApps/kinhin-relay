import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type { QueueEntry } from "@kinhin-relay/machine-protocol";
import { createDb } from "../db/index.ts";
import { exclusively } from "../durable-objects/router-lock.ts";
import {
  ROUTE_KEY,
  type StoredRoute,
  WAIT_KEY,
  WAIT_POLL_MS,
  WAITING_TOLD_KEY,
  type WaitingJob,
  type WaitingTold,
  waitingFrom,
  wantsKey,
} from "../durable-objects/router-line.ts";
import type { PickedJob } from "../durable-objects/router.ts";
import type { Env } from "../env.ts";
import { clearJobMachine, setJobMachine } from "../ingest/jobs.ts";
import { logDispatch } from "../log.ts";
import {
  canClaim,
  type MachinePick,
  newRouteId,
  type QueuedJob,
  type RouteDecision,
  routeLabel,
  waitingDecision,
  waitingLine,
} from "../routing/routing.ts";
import {
  MAX_REQUEUES,
  NO_MACHINE_GIVE_UP_MS,
  type StrandedReason,
  strandedJobName,
} from "../routing/stranded-jobs.ts";
import { call, type CallFailed } from "./call.ts";
import { forget, forgetAll, listed, store, stored } from "./durable-storage.ts";
import { RouterHost } from "./router.ts";
import { wakeIn } from "./router-routes.ts";
import { skipsUnhealthy } from "./router-health.ts";
import { pickMachine } from "./router-pick.ts";
import { WorkerEnv } from "./worker-env.ts";

/** Tells each full machine a job that fit it went elsewhere, so its app can say so. */
export const tellSpilled = Effect.fn("router.tell_spilled")(function* (machineIds: string[]) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;
  const at = Date.now();

  function tell(id: string) {
    function unsent(failed: CallFailed) {
      host.log.warn("router.spillover_not_sent", "spillover not sent to machine", {
        machineId: id,
        error: failed.error,
      });

      return id;
    }

    return call(async () => env.MACHINE_LINK.getByName(id).spilled(at)).pipe(
      Effect.map(() => id),
      Effect.catch((failed) => Effect.succeed(failed).pipe(Effect.map(unsent))),
    );
  }

  yield* Effect.forEach(machineIds, tell, { concurrency: "unbounded" });
});

/**
 * Every machine that fits is full and nothing else in the order takes the job: it waits in line
 * for a slot instead of failing. The pick answers the route's label now, so the job sits queued
 * on GitHub (up to its 24 hours) like any job waiting for a self-hosted runner; drain makes the
 * route once a machine has room.
 */
export const enqueue = Effect.fn("router.wait")(function* (
  job: PickedJob,
  decision: Extract<RouteDecision, { runner: null }>,
) {
  // It waits for the machines of the step that found them full.
  const runners = Option.fromNullishOr(
    decision.skipped.find((step) => step.reason === "machine_full")?.runners,
  );

  const narrowed = Option.match(runners, {
    onNone: () => job,
    onSome: (machineRunners) => ({ ...job, machineRunners }),
  });

  const waiting: WaitingJob = {
    id: newRouteId(),
    queuedAt: Date.now(),
    repositoryId: job.repositoryId,
    runId: job.runId,
    job: narrowed,
  };

  yield* store({ [WAIT_KEY + waiting.id]: waiting });
  yield* wakeIn(WAIT_POLL_MS);

  // Its routing.decision line (result "waiting") says why, and which route it waits on.
  return waitingDecision(decision, routeLabel(waiting.id));
});

const said = (jobs: QueueEntry[] | number | undefined) =>
  Option.fromNullishOr(jobs).pipe(
    Option.filter((found) => !Array.isArray(found) || found.length > 0),
    Option.match({ onNone: () => "", onSome: (found) => JSON.stringify(found) }),
  );

/**
 * Tells each machine which of this workspace's jobs wait on it, when that changed since it was
 * last told, including machines no job waits on any more. `workspaceId` is unknown when no job is
 * left, and then comes from the last time.
 */
const tellWaiting = Effect.fnUntraced(function* (
  waitingOn: Map<string, QueueEntry[]>,
  workspaceId: Option.Option<string>,
) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;
  const told = Option.fromNullishOr(yield* stored<WaitingTold>(WAITING_TOLD_KEY));
  const workspace = Option.orElse(workspaceId, () => Option.map(told, (last) => last.workspaceId));

  const before: WaitingTold["machines"] = Option.match(told, {
    onNone: () => ({}),
    onSome: (last) => last.machines,
  });

  const ids = new Set([...Object.keys(before), ...waitingOn.keys()]);
  const changed = [...ids].filter((id) => said(waitingOn.get(id)) !== said(before[id]));

  function tellOne(to: string, id: string) {
    function unsent(failed: CallFailed) {
      host.log.warn("router.waiting_count_not_sent", "waiting count not sent to machine", {
        machineId: id,
        error: failed.error,
      });

      return id;
    }

    const jobs = waitingOn.get(id) ?? [];

    return call(async () => env.MACHINE_LINK.getByName(id).setWaiting(to, jobs)).pipe(
      Effect.map(() => id),
      Effect.catch((failed) => Effect.succeed(failed).pipe(Effect.map(unsent))),
    );
  }

  const tellAll = (to: string) =>
    Effect.forEach(changed, (id) => tellOne(to, id), { concurrency: "unbounded" }).pipe(
      Effect.flatMap(() =>
        store({
          [WAITING_TOLD_KEY]: { workspaceId: to, machines: Object.fromEntries(waitingOn) },
        }),
      ),
    );

  const due = Option.filter(workspace, () => changed.length > 0);

  yield* Effect.transposeOption(Option.map(due, tellAll));
});

// Ends a queued job no machine can take, with the reason, so its run finishes (StrandedJob logs
// how it went).
const end = Effect.fnUntraced(function* (entry: WaitingJob, reason: StrandedReason) {
  const env: Env = yield* WorkerEnv;
  const jobId = entry.jobId ?? 0;

  const start = call(async () =>
    env.STRANDED_JOB.getByName(strandedJobName(entry.id, jobId)).start({
      routeId: entry.id,
      jobId,
      installationId: entry.job.installationId,
      repo: entry.job.repo,
      reason,
    }),
  );

  // StrandedJob ends jobs on GitHub only. Another forge's own timeout ends this one.
  const onGitHub = Effect.succeed(entry.job.forge === undefined);

  yield* start.pipe(Effect.when(onGitHub));
});

/**
 * Ends a route whose job didn't reach its machine and puts the job back in line under the same
 * id, giving back the machine's slot.
 */
export const backInLine = Effect.fn("router.back_in_line")(function* (
  route: StoredRoute,
  entry: WaitingJob,
) {
  const env: Env = yield* WorkerEnv;

  yield* forget(ROUTE_KEY + route.id);
  yield* store({ [WAIT_KEY + route.id]: { ...entry, jobId: route.jobId } });
  yield* call(async () => env.MACHINE_LINK.getByName(route.machineId).dropHold(route.id));
  yield* wakeIn(WAIT_POLL_MS);
});

// Ends a waiting job once it's still in line under the lock: a machine may have taken it
// meanwhile. True when it ended.
const endWaiting = Effect.fnUntraced(function* (entry: WaitingJob) {
  const key = WAIT_KEY + entry.id;

  const taken = exclusively(
    Effect.gen(function* () {
      const still = Option.isSome(Option.fromNullishOr(yield* stored<WaitingJob>(key)));
      const yes = Effect.succeed(still);

      yield* forget(key).pipe(Effect.when(yes));

      return still;
    }),
  );

  const ended = yield* taken;
  const yes = Effect.succeed(ended);

  yield* end(entry, "no_machine").pipe(Effect.when(yes));

  return ended;
});

/**
 * Notes how long a queued waiting job has had no machine online that could take it, and ends it
 * once that's NO_MACHINE_GIVE_UP_MS, so it doesn't sit queued for 24 hours. A job whose machines
 * are only busy keeps waiting. True when the job ended.
 */
const noMachine = Effect.fnUntraced(function* (entry: WaitingJob, none: boolean, now: number) {
  const key = WAIT_KEY + entry.id;
  const since = Option.fromNullishOr(entry.noMachineSince);

  const state = Match.value({
    queued: entry.jobId !== undefined,
    // Another forge's job keeps waiting for a machine to come back: nothing here can end it.
    none: none && !entry.job.forge,
    noted: Option.isSome(since),
  }).pipe(
    Match.when({ queued: false }, () => "unqueued" as const),
    Match.when({ none: false, noted: true }, () => "busy_again" as const),
    Match.when({ none: false }, () => "busy" as const),
    Match.when({ noted: false }, () => "first_none" as const),
    Match.orElse(() => "none" as const),
  );

  const overdue = Option.exists(since, (at) => now - at >= NO_MACHINE_GIVE_UP_MS);

  const busyAgain = store({ [key]: { ...entry, noMachineSince: undefined } }).pipe(
    Effect.map(() => false),
  );

  const firstNone = store({ [key]: { ...entry, noMachineSince: now } }).pipe(
    Effect.map(() => false),
  );

  const giveUp = Match.value(overdue).pipe(
    Match.when(true, () => endWaiting(entry)),
    Match.orElse(() => Effect.succeed(false)),
  );

  return yield* Match.value(state).pipe(
    Match.when("busy_again", () => busyAgain),
    Match.when("first_none", () => firstNone),
    Match.when("none", () => giveUp),
    Match.orElse(() => Effect.succeed(false)),
  );
});

// What one pass of the line learned: per set of machines a job wants that took none, true when
// none of them is online (the job ends after a while), false when they're only busy (it waits);
// per set of wanted machines that are all busy, their ids; and the jobs waiting on each machine.
interface Pass {
  readonly stuck: Map<string, boolean>;
  readonly busy: Map<string, string[]>;
  readonly waitingOn: Map<string, QueueEntry[]>;
  left: number;
}

type Tried = { readonly sent: boolean } | { readonly none: boolean };

// Asks for a machine for the first job of its kind in the line, and sends it if one took it.
const tryPick = Effect.fnUntraced(function* (entry: WaitingJob, wants: string, pass: Pass) {
  const skips = yield* skipsUnhealthy(entry.job.workspaceId);

  const pick: MachinePick = yield* pickMachine(entry.job, { waiting: entry, ignoreHealth: !skips });

  function learned(found: Exclude<MachinePick, string>): Tried {
    const full = Option.filter(Option.fromNullishOr(found), (answer) => "full" in answer);
    const limited = Option.exists(Option.fromNullishOr(found), (answer) => "rateLimited" in answer);
    const none = !(Option.isSome(full) || limited);

    pass.stuck.set(wants, none);

    for (const answer of Option.toArray(full))
      pass.busy.set(wants, ("machineIds" in answer && answer.machineIds) || []);

    return { none };
  }

  const sent = () => handOff(entry).pipe(Effect.map((delivered): Tried => ({ sent: delivered })));

  const notTaken = (found: Exclude<MachinePick, string>) =>
    Effect.succeed(found).pipe(Effect.map(learned));

  return yield* Match.value(pick).pipe(Match.when(Match.string, sent), Match.orElse(notTaken));
});

// Gives one waiting job a machine if one is free, else counts it toward its machines' queues.
const drainOne = Effect.fnUntraced(function* (entry: WaitingJob, pass: Pass, now: number) {
  const wants = wantsKey(entry.job);
  const known = Option.fromNullishOr(pass.stuck.get(wants));

  const tried: Tried = yield* Option.match(known, {
    onNone: () => tryPick(entry, wants, pass),
    onSome: (none) => Effect.succeed({ none }),
  });

  function waits() {
    pass.left++;

    const queued: QueueEntry = {
      repo: entry.job.repo,
      since: entry.queuedAt,
      ...Option.match(Option.fromNullishOr(entry.name), {
        onNone: () => ({}),
        onSome: (name) => ({ name }),
      }),
      ...Option.match(Option.fromNullishOr(entry.workflow), {
        onNone: () => ({}),
        onSome: (workflow) => ({ workflow }),
      }),
    };

    for (const id of pass.busy.get(wants) ?? [])
      pass.waitingOn.set(id, [...(pass.waitingOn.get(id) ?? []), queued]);

    return pass.left;
  }

  function handed(delivered: boolean) {
    pass.left += Number(!delivered);

    return pass.left;
  }

  const stuck = (none: boolean) =>
    noMachine(entry, none, now).pipe(
      Effect.map((ended) =>
        Match.value(ended).pipe(
          Match.when(true, () => pass.left),
          Match.orElse(waits),
        ),
      ),
    );

  const handedOver = ({ sent }: { readonly sent: boolean }) =>
    Effect.succeed(sent).pipe(Effect.map(handed));

  yield* Match.value(tried).pipe(
    Match.when({ sent: Match.boolean }, handedOver),
    Match.orElse(({ none }) => stuck(none)),
  );
});

// Drops the waiting jobs past their 24 hours (waitingLine) and answers the rest in line order.
const liveLine = Effect.fnUntraced(function* (now: number) {
  const rows = yield* listed<WaitingJob>(WAIT_KEY);
  const line = waitingLine([...rows.values()], now);
  const live = new Set(line.map((entry) => WAIT_KEY + entry.id));
  const expired = [...rows.keys()].filter((key) => !live.has(key));
  const batches = Array.from({ length: Math.ceil(expired.length / 128) }, (_, i) => i * 128);

  // delete() takes at most 128 keys at a time.
  yield* Effect.forEach(batches, (start) => forgetAll(expired.slice(start, start + 128)));

  return line;
});

/**
 * Gives free machine slots to waiting jobs, longest waiting first. A job a machine takes gets its
 * route under the id its pick answered, and once its `queued` webhook has come, goes to the
 * machine. Jobs that want the same machines as one that found none free wait their turn behind
 * it.
 */
export const drain = Effect.fn("router.drain")(function* () {
  const now = Date.now();
  const line = yield* liveLine(now);
  const pass: Pass = { stuck: new Map(), busy: new Map(), waitingOn: new Map(), left: 0 };

  for (const entry of line) yield* drainOne(entry, pass, now);

  yield* tellWaiting(pass.waitingOn, Option.fromNullishOr(line[0]?.job.workspaceId));

  const more = Effect.succeed(pass.left > 0);

  yield* wakeIn(WAIT_POLL_MS).pipe(Effect.when(more));
});

/**
 * Puts a claimed job back in line when its machine went offline before the job reached it
 * (MachineLink.run said "offline"), so it doesn't sit queued on a label nobody serves (#71). The
 * next machine with room takes it, or the same one once it reconnects; until then it waits like
 * a job for a full machine. The job keeps its place in line and its label.
 */
export const requeue = Effect.fn("router.requeue")(function* (routeId: string) {
  const host = yield* RouterHost;

  const moved = yield* exclusively(
    Effect.gen(function* () {
      const route = Option.fromNullishOr(yield* stored<StoredRoute>(ROUTE_KEY + routeId)).pipe(
        Option.filter(
          (found) => found.job !== undefined && found.jobId !== undefined && found.state !== "done",
        ),
      );

      const back = (found: StoredRoute) => backInLine(found, waitingFrom(found, found.job!));

      yield* Effect.transposeOption(Option.map(route, back));

      return Option.isSome(route);
    }),
  );

  function said() {
    host.log.info("router.requeued", "job back in line: machine went offline", {
      routeId,
      reason: "machine_offline",
    });

    return moved;
  }

  const again = Effect.succeed(moved);

  yield* again.pipe(
    Effect.map(said),
    Effect.flatMap(() => drain()),
    Effect.when(again),
  );
});

/**
 * Puts a job back in line when it was sent to a machine but never started there: the machine
 * reported its runner failed, or went offline and its runner isn't connected to GitHub
 * (MachineLink). The machine's runner is already removed, so the next machine with room mints
 * another on the same label. The machine it was sent to goes last. After MAX_REQUEUES the job
 * ends instead (StrandedJob).
 */
export const requeueSent = Effect.fn("router.requeue_sent")(function* (
  routeId: string,
  jobId: number,
  machineId: string,
) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;

  const moved = yield* exclusively(
    Effect.gen(function* () {
      const route = Option.fromNullishOr(yield* stored<StoredRoute>(ROUTE_KEY + routeId)).pipe(
        Option.filter(
          (found) =>
            found.job !== undefined && found.jobId === jobId && found.machineId === machineId,
        ),
      );

      function move(found: StoredRoute) {
        const requeues = (found.requeues ?? 0) + 1;
        const entry: WaitingJob = { ...waitingFrom(found, found.job!), requeues, avoid: machineId };
        const ended = forget(ROUTE_KEY + found.id).pipe(Effect.map(() => entry));
        const back = backInLine(found, entry).pipe(Effect.map(() => entry));

        const step = Match.value(requeues > MAX_REQUEUES).pipe(
          Match.when(true, () => ended),
          Match.orElse(() => back),
        );

        return step.pipe(Effect.map((sent) => ({ entry: sent, requeues })));
      }

      return yield* Effect.transposeOption(Option.map(route, move));
    }),
  );

  const after = (found: { entry: WaitingJob; requeues: number }) =>
    Effect.gen(function* () {
      yield* call(() => clearJobMachine(createDb(env.DB), jobId, machineId));
      host.log.info("router.requeued", "job back in line: it never started on its machine", {
        routeId,
        machineId,
        jobId,
        reason: "not_started",
        requeues: found.requeues,
      });

      yield* Match.value(found.requeues > MAX_REQUEUES).pipe(
        Match.when(true, () => end(found.entry, "runner_failed")),
        Match.orElse(() => drain()),
      );
    });

  yield* Effect.transposeOption(Option.map(moved, after));
});

/**
 * Drops a waiting job that ended before any machine took it, such as a cancelled run. Its
 * `completed` webhook calls this.
 */
export const dropWaiting = Effect.fn("router.drop_waiting")(function* (
  routeId: string,
  job: QueuedJob,
) {
  const key = WAIT_KEY + routeId;
  const waiting = Option.fromNullishOr(yield* stored<WaitingJob>(key));
  const theirs = Effect.succeed(Option.exists(waiting, (entry) => canClaim(entry, job)));

  // Drain counts the jobs left, so the machines it waited on hear one fewer.
  yield* forget(key).pipe(
    Effect.flatMap(() => wakeIn(0)),
    Effect.when(theirs),
  );
});

type ClaimedRoute = StoredRoute & { readonly jobId: number };

function claimed(route: StoredRoute): route is ClaimedRoute {
  return route.jobId !== undefined;
}

// Sends the route's job to its machine. False when sending failed or the machine went offline:
// the job goes back in line, in its old place.
const dispatch = Effect.fnUntraced(function* (entry: WaitingJob, route: ClaimedRoute) {
  const env: Env = yield* WorkerEnv;
  const { workspaceId } = entry.job;

  const fields = {
    source: "waiting_line" as const,
    routeId: route.id,
    machineId: route.machineId,
    workspaceId,
    jobId: route.jobId,
  };

  const startedAt = Date.now();

  function delivered(result: "sent" | "already_sent" | "offline" | "wrong_place") {
    const now = Date.now();

    logDispatch({ ...fields, result, sendMs: now - startedAt, waitMs: now - entry.queuedAt });

    return result !== "offline";
  }

  function failed(error: CallFailed) {
    logDispatch({
      ...fields,
      result: "error",
      error: error.error,
      waitMs: Date.now() - entry.queuedAt,
    });

    return false;
  }

  const machine = env.MACHINE_LINK.getByName(route.machineId);

  const sent = yield* call(() =>
    setJobMachine(createDb(env.DB), route.jobId, route.machineId),
  ).pipe(
    Effect.flatMap(() => call(async () => machine.run({ route, workspaceId }))),
    Effect.map(delivered),
    Effect.catch((error) => Effect.succeed(error).pipe(Effect.map(failed))),
  );

  const back = backInLine(route, entry).pipe(Effect.map(() => false));

  return yield* Match.value(sent).pipe(
    Match.when(true, () => Effect.succeed(true)),
    Match.orElse(() => back),
  );
});

/**
 * Sends a waiting job its machine took to that machine, once its `queued` webhook has said which
 * job it is (before that, the route waits for claim like any other).
 */
export const handOff = Effect.fn("router.hand_off")(function* (entry: WaitingJob) {
  const route = yield* stored<StoredRoute>(ROUTE_KEY + entry.id);
  const found = Option.fromNullishOr(route).pipe(Option.filter(claimed));

  return yield* Option.match(found, {
    onNone: () => Effect.succeed(true),
    onSome: (claim) => dispatch(entry, claim),
  });
});
