import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type { MachineRunners } from "@kinhin-relay/runner-order";
import { createDb } from "../db/index.ts";
import {
  MACHINE_HEALTH_KEY,
  ROUTE_KEY,
  type StoredRoute,
  WAIT_KEY,
  type WaitingJob,
} from "../durable-objects/router-line.ts";
import { exclusively } from "../durable-objects/router-lock.ts";
import {
  addedCandidate,
  admittedMachines,
  connectedCandidate,
  fittingMachines,
  healthyMachines,
  ownerAccessNeeded,
  type PickFor,
  pickOrder,
  type PoolEntry,
  type PoolMachine,
  poolEntry,
  reserveBlocked,
  reservedRoute,
  unpicked,
  workspaceMachines,
} from "../durable-objects/router-pool.ts";
import type { PickedJob } from "../durable-objects/router.ts";
import type { Env } from "../env.ts";
import type { MachineHealth } from "../routing/machine-health.ts";
import {
  type Candidate,
  chooseAndHold,
  chooseMachine,
  fullMachines,
  type HeldSlots,
  heldSlots,
  lastPicked,
  type MachinePick,
  machineWant,
  newRouteId,
  readyMachines,
  type Rerun,
  routeLabel,
  type Waiting,
} from "../routing/routing.ts";
import { call } from "./call.ts";
import { forget, store, stored } from "./durable-storage.ts";
import { RouterHost } from "./router.ts";
import { liveRoutes } from "./router-routes.ts";
import { machineHealth } from "./router-health.ts";
import { type OwnerAccess, orgRunners, ownerCanRead, repoRunners } from "./router-runners.ts";
import { WorkerEnv } from "./worker-env.ts";

/** What a pick is for, and whether it looks past machines failing jobs in setup. */
export interface PickOptions {
  readonly rerun?: Rerun;
  readonly waiting?: Waiting;
  readonly ignoreHealth?: boolean;
  readonly runners?: MachineRunners;
}

/** The machines a reserve chooses among, and what it needs to know about each. */
interface Reservable {
  readonly candidates: Candidate[];
  readonly routingLabels: Map<string, string | undefined>;
  // The OS of each machine's two places, for the route to say where its job goes.
  readonly places: Map<string, { host: string | null; vm: string | null }>;
  // Machines due a trial job: the one chosen is marked as having its trial out.
  readonly trials: Map<string, MachineHealth>;
}

// The full machines that fit, when none had a free slot, else none.
function noneFree(job: PickedJob, candidates: Candidate[], taken: HeldSlots): MachinePick {
  const full = fullMachines(candidates, taken, machineWant(job), job);
  const machineIds = readyMachines(candidates, machineWant(job), job).map((m) => m.id);

  return Option.match(Option.fromNullishOr(full), {
    onNone: (): MachinePick => null,
    onSome: (found): MachinePick => ({ full: found, machineIds }),
  });
}

// Chooses among the candidates and stores the route that holds the chosen machine. Runs with no
// other request let in (reserve).
const reserveNow = Effect.fnUntraced(function* (job: PickedJob, pick: PickFor, from: Reservable) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;
  const { rerun, waiting } = pick;
  const now = Date.now();
  const routes = yield* liveRoutes(now);
  const prior = routes.find((r) => r.id === rerun?.routeId);
  const waitingKey = Option.map(Option.fromNullishOr(waiting), (w) => WAIT_KEY + w.id);

  const waitingNow = Option.flatMap(
    yield* Effect.transposeOption(Option.map(waitingKey, stored<WaitingJob>)),
    Option.fromNullishOr,
  );

  const waitingJob = Option.getOrUndefined(waitingNow);
  const blocked = reserveBlocked(prior, pick, waitingJob);
  const held = heldSlots(routes, now);
  const picked = lastPicked(routes);
  const routeId = rerun?.routeId ?? waiting?.id ?? newRouteId();
  // The job behind the route, when it's already queued (a re-run, or a waiting job claimed).
  const jobId = rerun?.jobId ?? waitingJob?.jobId;
  const order = pickOrder(from.candidates, job, prior, waitingJob);

  // This Router's held routes count against each machine's slots, and a machine whose
  // MachineLink refused the hold counts as full.
  function withTaken(taken: Set<string>): HeldSlots {
    return new Map([...held, ...[...taken].map((id) => [id, Infinity] as const)]);
  }

  let refused = new Set<string>();

  function choose(taken: Set<string>) {
    refused = taken;
    const slots = withTaken(taken);

    return order.reduce<Candidate | null>(
      (found, candidates) =>
        found ?? chooseMachine(candidates, slots, picked, machineWant(job), job),
      null,
    );
  }

  // A connected machine may also be in other workspaces, so its own MachineLink holds a slot for
  // this route too, counting every workspace's holds: if the others took the last slot, try the
  // next machine. A runner added from GitHub belongs to one installation, so to this workspace
  // alone, and the lock here is enough.
  async function hold(candidate: Candidate) {
    return (
      from.routingLabels.get(candidate.id) !== undefined ||
      env.MACHINE_LINK.getByName(candidate.id).reserve({ routeId, workspaceId: job.workspaceId })
    );
  }

  const chosen = Effect.suspend(() => call(() => chooseAndHold(choose, hold)));

  function routed(machine: Candidate) {
    const routingLabel = from.routingLabels.get(machine.id);

    const route: StoredRoute = reservedRoute({
      routeId,
      machine,
      job,
      now,
      jobId,
      attempt: rerun ?? waitingJob,
      routingLabel,
      waitingNow: waitingJob,
      host: from.places.get(machine.id),
    });

    const trial = Option.fromNullishOr(from.trials.get(machine.id));

    function trialOut(state: MachineHealth) {
      host.log.info("machine.health_trial", "trial job for a machine failing jobs in setup", {
        machineId: machine.id,
      });

      return { [MACHINE_HEALTH_KEY + machine.id]: { ...state, trialAt: now } };
    }

    const trialStored = (state: MachineHealth) => store(trialOut(state));
    const waited = Effect.succeed(waiting !== undefined);
    const answer: MachinePick = routingLabel ?? routeLabel(route.id);

    const unlined = forget(WAIT_KEY + routeId).pipe(Effect.when(waited));
    const trialMarked = Effect.transposeOption(Option.map(trial, trialStored));

    return store({ [ROUTE_KEY + route.id]: route }).pipe(
      Effect.andThen(unlined),
      Effect.andThen(trialMarked),
      Effect.map(() => answer),
    );
  }

  // After the choice, which leaves the machines that refused the hold in `refused`.
  const none = () => Effect.succeed(noneFree(job, from.candidates, withTaken(refused)));

  function reserved(machine: Candidate | null) {
    return Option.match(Option.fromNullishOr(machine), { onNone: none, onSome: routed });
  }

  const reserving = chosen.pipe(Effect.flatMap(reserved));

  return yield* Match.value(blocked).pipe(
    Match.when(true, () => Effect.succeed<MachinePick>(null)),
    Match.orElse(() => reserving),
  );
});

/**
 * Chooses among the candidates and stores the route that holds the chosen machine, one pick at a
 * time. The only I/O is storage and the chosen machine's MachineLink hold, so the lock is held for
 * milliseconds. When none has a free slot, the full ones that fit (fullMachines), else null.
 */
const reserve = Effect.fn("router.reserve")(function* (
  job: PickedJob,
  pick: PickFor,
  from: Reservable,
) {
  return yield* exclusively(reserveNow(job, pick, from));
});

// Whether each admitted machine's owner can read the job's repo, asking GitHub only when needed.
function ownerAccesses(admitted: PoolMachine[], pool: Map<string, PoolEntry>, job: PickedJob) {
  function access(machine: PoolMachine) {
    const entry = pool.get(machine.id)!;
    const ask = ownerCanRead(machine.id, Option.fromNullishOr(entry.ownerGithubId), job);

    return Match.value(ownerAccessNeeded(machine, entry, job)).pipe(
      Match.when("allowed", () => Effect.succeed<OwnerAccess>(true)),
      Match.when("denied", () => Effect.succeed<OwnerAccess>(false)),
      Match.orElse(() => ask),
    );
  }

  return Effect.forEach(admitted, access, { concurrency: "unbounded" });
}

/**
 * A route to a free machine with the job's labels whose sharing takes the job, else why none could
 * (unavailableMachines), or null.
 *
 * The slow reads (D1, GitHub, each machine's live status) happen first, with nothing locked, so one
 * workspace's picks run side by side and a slow GitHub call holds up only its own pick. Only the
 * choice and the route that reserves the machine run one at a time (reserve), against the routes
 * as they stand then, so two picks can't both take the same machine.
 *
 * A machine whose jobs keep failing in setup sits the pick out unless it's due its trial job
 * (src/routing/machine-health.ts), or `ignoreHealth`.
 */
export const pickMachine = Effect.fn("router.pick_machine")(function* (
  job: PickedJob,
  options: PickOptions = {},
) {
  const env: Env = yield* WorkerEnv;
  const { rerun, waiting, ignoreHealth = false, runners: only = job.machineRunners } = options;
  const pick: PickFor = { rerun, waiting, only };
  const db = createDb(env.DB);

  const health = yield* Match.value(ignoreHealth).pipe(
    Match.when(true, () => Effect.succeed(new Map<string, MachineHealth>())),
    Match.orElse(() => machineHealth()),
  );

  const machines = yield* call(() => workspaceMachines(db, job.workspaceId));
  const fits = fittingMachines(machines, job, pick);
  const entries = fits.map(poolEntry);
  const pool = new Map(entries.map((entry) => [entry.id, entry]));
  const admitted = admittedMachines(fits, pool, job);
  const readable = yield* ownerAccesses(admitted, pool, job);
  const now = Date.now();
  const { live, unhealthy, trials } = healthyMachines(admitted, readable, health, pool, job, now);
  const added = live.filter((machine) => machine.source === "github");
  const wantsOrg = Effect.succeed(added.some((machine) => machine.githubRepositoryId === null));
  const wantsRepo = Effect.succeed(added.some((machine) => machine.githubRepositoryId !== null));

  const [org, repo] = yield* Effect.all(
    [orgRunners(job).pipe(Effect.when(wantsOrg)), repoRunners(job).pipe(Effect.when(wantsRepo))],
    { concurrency: "unbounded" },
  );

  const orgList = Option.getOrUndefined(Option.flatMap(org, (read) => read.list));
  const repoList = Option.getOrUndefined(Option.flatMap(repo, (read) => read.list));

  // GitHub's API limit kept a machine out of this pick: when nothing else takes the job, the pick
  // says so instead of reporting no idle machine.
  const rateLimited =
    Option.exists(org, (read) => read.rateLimited) ||
    Option.exists(repo, (read) => read.rateLimited) ||
    readable.includes("rate_limited");

  function candidate(machine: PoolMachine) {
    const entry = pool.get(machine.id)!;
    const status = call(() => env.MACHINE_LINK.getByName(machine.id).status());
    const connected = status.pipe(Effect.map((found) => connectedCandidate(entry, found)));

    return Match.value(machine.source).pipe(
      Match.when("github", () =>
        Effect.succeed(addedCandidate(machine, entry, orgList, repoList, job)),
      ),
      Match.orElse(() => connected),
    );
  }

  const candidates = yield* Effect.forEach(live, candidate, { concurrency: "unbounded" });

  const reserved = yield* reserve(job, pick, {
    candidates,
    routingLabels: new Map(fits.map((m) => [m.id, m.routingLabel ?? undefined])),
    places: new Map(fits.map((m) => [m.id, { host: m.os, vm: m.isolatedOs }])),
    trials,
  });

  return reserved ?? unpicked(entries, job, { rerun, rateLimited, unhealthy });
});
