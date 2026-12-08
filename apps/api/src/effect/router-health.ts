import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { type ProviderAccess, unhealthyCauseText } from "@kinhin-relay/activity";
import { providersOfAppSlugs, type HostedProviderId } from "@kinhin-relay/providers";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import {
  HEALTH_KEY,
  MACHINE_HEALTH_KEY,
  MISS_KEY,
  SEEN_KEY,
  SPEND_TTL_MS,
} from "../durable-objects/router-line.ts";
import { runInObject } from "../durable-objects/run-effect.ts";
import type { Env } from "../env.ts";
import { appInstallationToken, orgAppSlugs } from "../github/github-app.ts";
import { machineIssue } from "../operator/machine-issues.ts";
import { recordOutcomes } from "../operator/health-issues.ts";
import { afterJob, type MachineHealth, type MachineOutcome } from "../routing/machine-health.ts";
import {
  cleared,
  healthGate,
  healthId,
  type HealthGate,
  type JobSignal,
  type LabelHealth,
  updateHealth,
} from "../routing/provider-health.ts";
import {
  APP_CHECKED,
  APPS_TTL_MS,
  missed,
  missGate,
  missId,
  type RepoMiss,
  SEEN_TTL_MS,
  seenId,
} from "../routing/provider-takeover.ts";
import { call, type CallFailed } from "./call.ts";
import { forget, forgetAll, listed, store, stored } from "./durable-storage.ts";
import { RouterHost } from "./router.ts";
import { WorkerEnv } from "./worker-env.ts";

type Unhealthy = Exclude<HealthGate, "ok" | "trial">;

/**
 * None when the runner type may take the job, marking it as the trial when it's due one; else why
 * it's skipped.
 */
export const checkHealth = Effect.fn("router.check_health")(function* (id: string) {
  const host = yield* RouterHost;
  const key = HEALTH_KEY + id;
  const state = yield* stored<LabelHealth>(key);
  const now = Date.now();

  function tried() {
    host.log.info("provider.health_trial", "trial job for an unhealthy runner type", {
      runnerType: id,
    });

    return Option.none<Unhealthy>();
  }

  const trial = store({ [key]: { ...state, trialAt: now } }).pipe(Effect.map(tried));

  return yield* Match.value(healthGate(state, now)).pipe(
    Match.when("ok", () => Effect.succeed(Option.none<Unhealthy>())),
    Match.when("trial", () => trial),
    Match.orElse((why) => Effect.succeed(Option.some(why))),
  );
});

// The hosted providers whose GitHub Apps an org installed, read from GitHub. None when GitHub
// can't say, which never skips a provider.
function readInstalled(env: Env, installationId: number, accountLogin: string) {
  const host = RouterHost;

  return Effect.gen(function* () {
    const { log } = yield* host;

    function unknown(failed: CallFailed) {
      log.warn("github.apps_unavailable", "org's installed apps unavailable", {
        installationId,
        error: failed.error,
      });

      return Option.none<HostedProviderId[]>();
    }

    return yield* call(async () =>
      providersOfAppSlugs(
        await orgAppSlugs(await appInstallationToken(env, installationId), accountLogin),
      ),
    ).pipe(
      Effect.map((apps) => Option.some(apps)),
      Effect.catch((failed) => Effect.succeed(failed).pipe(Effect.map(unknown))),
    );
  });
}

// Whether the org has the provider's App installed, as GitHub last said within APPS_TTL_MS.
const notInstalled = Effect.fnUntraced(function* (
  key: HostedProviderId,
  installationId: number,
  accountLogin: string,
) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;

  const read = readInstalled(env, installationId, accountLogin).pipe(
    Effect.provideService(RouterHost, host),
  );

  const installed = yield* call(() =>
    host.caches.providerApps.get(
      installationId,
      APPS_TTL_MS,
      () => runInObject(read),
      Option.isSome,
    ),
  );

  return Option.exists(installed, (apps) => !apps.includes(key));
});

// None when the provider may take a job of the repo, marking it as the repo's trial when due.
const repoGate = Effect.fnUntraced(function* (key: HostedProviderId, repositoryId: number) {
  const host = yield* RouterHost;
  const id = MISS_KEY + missId(key, repositoryId);
  const state = yield* stored<RepoMiss>(id);
  const now = Date.now();

  function tried() {
    host.log.info("provider.repo_trial", "trial job for a provider that missed the repo", {
      provider: key,
      repositoryId,
    });

    return Option.none<ProviderAccess>();
  }

  const trial = store({ [id]: { ...state, trialAt: now } }).pipe(Effect.map(tried));

  return yield* Match.value(missGate(state, now)).pipe(
    Match.when("ok", () => Effect.succeed(Option.none<ProviderAccess>())),
    Match.when("trial", () => trial),
    Match.orElse((why) => Effect.succeed(Option.some(why))),
  );
});

/**
 * None when a hosted provider may take the repo's job, marking it as the repo's trial when it's
 * due one; else why it can't. The installed-apps check only covers orgs (GitHub lists an org's
 * installed Apps, not a personal account's) and the providers in APP_CHECKED. Unknown never
 * skips.
 */
export const checkAccess = Effect.fn("router.check_access")(function* (
  key: HostedProviderId,
  job: { readonly installationId: number; readonly repositoryId: number },
  accountType: string | null,
  accountLogin: string | null,
) {
  const login = Option.fromNullishOr(accountLogin).pipe(
    Option.filter(() => accountType === "Organization" && APP_CHECKED.includes(key)),
  );

  const missing = yield* Option.match(login, {
    onNone: () => Effect.succeed(false),
    onSome: (org) => notInstalled(key, job.installationId, org),
  });

  const refused = Effect.succeed(Option.some<ProviderAccess>({ cause: "not_installed" }));

  return yield* Match.value(missing).pipe(
    Match.when(true, () => refused),
    Match.orElse(() => repoGate(key, job.repositoryId)),
  );
});

/** A job of the repo waited on the provider with no runner and was taken over. */
export const providerMissed = Effect.fn("router.provider_missed")(function* (
  key: HostedProviderId,
  repositoryId: number,
) {
  const host = yield* RouterHost;
  const id = MISS_KEY + missId(key, repositoryId);
  const state = missed(yield* stored<RepoMiss>(id), Date.now());

  yield* store({ [id]: state });
  // Its next job there gets the minute again, not the slow-start wait.
  yield* forget(SEEN_KEY + seenId(key, repositoryId));
  host.log.info("provider.repo_missed", "provider missed a job of the repo", {
    provider: key,
    repositoryId,
    retryAt: state.retryAt,
  });
});

/** A runner picked up a job of the repo on the provider: it can see the repo again. */
export const providerPicked = Effect.fn("router.provider_picked")(function* (
  key: HostedProviderId,
  repositoryId: number,
) {
  const host = yield* RouterHost;

  yield* store({ [SEEN_KEY + seenId(key, repositoryId)]: Date.now() });

  const recovered = yield* forget(MISS_KEY + missId(key, repositoryId));

  function said() {
    host.log.info("provider.repo_recovered", "provider picked up a job of the repo again", {
      provider: key,
      repositoryId,
    });

    return recovered;
  }

  const wasMissed = Effect.succeed(recovered);

  yield* wasMissed.pipe(Effect.map(said), Effect.when(wasMissed));
});

/** Whether the provider picked up a job of the repo within SEEN_TTL_MS, so it can see it. */
export const providerSeen = Effect.fn("router.provider_seen")(function* (
  key: HostedProviderId,
  repositoryId: number,
) {
  const at = yield* stored<number>(SEEN_KEY + seenId(key, repositoryId));

  return Option.exists(Option.fromNullishOr(at), (seen) => Date.now() - seen < SEEN_TTL_MS);
});

const HEALTH_SAID = { true: "runner type recovered", false: "runner type unhealthy" } as const;

/** The 15-minute sweep's recent jobs on hosted provider labels (sweepProviderHealth). */
export const sweepHealth = Effect.fn("router.update_health")(function* (
  jobs: JobSignal[],
  now: number,
) {
  const host = yield* RouterHost;
  const rows = yield* listed<LabelHealth>(HEALTH_KEY);
  const states = new Map([...rows].map(([key, state]) => [key.slice(HEALTH_KEY.length), state]));
  const changes = [...updateHealth(states, jobs, now)];

  const kept = changes.flatMap(([id, state]) =>
    Option.toArray(Option.map(Option.fromNullishOr(state), (next) => [id, next] as const)),
  );

  const gone = changes.flatMap(([id, state]) =>
    Option.toArray(
      Option.map(
        Option.liftPredicate(state, (found) => found === null),
        () => HEALTH_KEY + id,
      ),
    ),
  );

  const flipped = kept.filter(
    ([id, state]) => (state.trippedAt === null) !== (states.get(id)?.trippedAt == null),
  );

  for (const [id, state] of flipped) {
    const healthy = state.trippedAt === null;

    host.log.info("provider.health_changed", HEALTH_SAID[`${healthy}`], {
      runnerType: id,
      healthy,
      misses: state.misses,
    });
  }

  const puts = Object.fromEntries(kept.map(([id, state]) => [HEALTH_KEY + id, state]));

  // put() and delete() take at most 128 keys at a time; a workspace has far fewer runner types.
  const anyKept = Effect.succeed(kept.length > 0);
  const anyGone = Effect.succeed(gone.length > 0);

  yield* store(puts).pipe(Effect.when(anyKept));
  yield* forgetAll(gone).pipe(Effect.when(anyGone));
});

/** The runner types the Router skips now, for the Router page. */
export const unhealthyTypes = Effect.fn("router.unhealthy")(function* () {
  const rows = yield* listed<LabelHealth>(HEALTH_KEY);

  const tripped = (state: LabelHealth) => state.trippedAt !== null;

  const shown = ({ key, label, misses, retryAt }: LabelHealth) => ({ key, label, misses, retryAt });

  return [...rows.values()].flatMap((state) =>
    Option.toArray(Option.map(Option.liftPredicate(state, tripped), shown)),
  );
});

/** "Try again now": clears a runner type, so jobs go to it again. */
export const clearHealth = Effect.fn("router.clear_health")(function* (key: string, label: string) {
  const id = HEALTH_KEY + healthId(key, label);

  const state = Option.fromNullishOr(yield* stored<LabelHealth>(id)).pipe(
    Option.filter((found) => found.trippedAt != null),
  );

  const next = Option.map(state, (found) => cleared(found, Date.now()));

  yield* Effect.transposeOption(Option.map(next, (health) => store({ [id]: health })));
});

async function readSkip(env: Env, workspaceId: string) {
  const [row] = await createDb(env.DB)
    .select({ skip: schema.workspace.skipUnhealthyRunners })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);

  return row?.skip !== false;
}

/**
 * Whether the workspace skips runners that aren't working (on unless turned off), read again
 * after a minute. A new pick reads it with the workspace (decide).
 */
export const skipsUnhealthy = Effect.fn("router.skips_unhealthy")(function* (workspaceId: string) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;

  return yield* call(() =>
    host.caches.skipSetting.get(workspaceId, SPEND_TTL_MS, () => readSkip(env, workspaceId)),
  );
});

/** Every machine failing jobs in setup or skipped for it, by machine id. */
export const machineHealth = Effect.fn("router.machine_health")(function* () {
  const rows = yield* listed<MachineHealth>(MACHINE_HEALTH_KEY);

  return new Map([...rows].map(([key, state]) => [key.slice(MACHINE_HEALTH_KEY.length), state]));
});

const MACHINE_SAID = {
  true: "machine recovered",
  false: "machine skipped for failing jobs in setup",
} as const;

// Logs a machine's health change and opens (or clears) the issue that emails the workspace's
// owners and admins (src/operator/machine-issues.ts).
const tellMachineHealth = Effect.fnUntraced(function* (
  machineId: string,
  next: Option.Option<MachineHealth>,
) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;
  const healthy = !Option.exists(next, (state) => state.trippedAt != null);

  host.log.info("machine.health_changed", MACHINE_SAID[`${healthy}`], {
    machineId,
    healthy,
    cause: Option.getOrUndefined(Option.map(next, (state) => state.cause)),
  });

  const cause = Option.getOrUndefined(Option.map(next, unhealthyCauseText));

  const open = (workspaceId: string) =>
    call(() =>
      recordOutcomes(createDb(env.DB), [machineIssue(workspaceId, machineId, cause)]),
    ).pipe(Effect.map(() => workspaceId));

  yield* Option.match(host.workspaceId, {
    onNone: () => Effect.succeed(""),
    onSome: open,
  });
});

/**
 * A job of this workspace finished on a machine: one that got past setup clears the machine, one
 * that failed in setup (or with a full disk) counts toward skipping it.
 */
export const machineJobEnded = Effect.fn("router.machine_job_ended")(function* (
  machineId: string,
  outcome: MachineOutcome,
) {
  const id = MACHINE_HEALTH_KEY + machineId;
  const state = yield* stored<MachineHealth>(id);
  const untouched = state === undefined && outcome.passed;

  const record = Effect.gen(function* () {
    const next = Option.fromNullishOr(afterJob(state, outcome, Date.now()));

    const cleared = Effect.succeed(Option.isNone(next));

    yield* Effect.transposeOption(Option.map(next, (health) => store({ [id]: health })));
    yield* forget(id).pipe(Effect.when(cleared));

    const tripped = Option.exists(next, (health) => health.trippedAt != null);
    const flipped = Effect.succeed(tripped !== (state?.trippedAt != null));

    yield* tellMachineHealth(machineId, next).pipe(Effect.when(flipped));
  });

  const touched = Effect.succeed(!untouched);

  yield* record.pipe(Effect.when(touched));
});

/** "Try again now": the machine's next job goes as its trial, without waiting for the timer. */
export const clearMachineHealth = Effect.fn("router.clear_machine_health")(function* (
  machineId: string,
) {
  const id = MACHINE_HEALTH_KEY + machineId;

  const state = Option.fromNullishOr(yield* stored<MachineHealth>(id)).pipe(
    Option.filter((found) => found.trippedAt != null),
  );

  const next = Option.map(state, (found) => ({ ...found, retryAt: Date.now(), trialAt: null }));

  yield* Effect.transposeOption(Option.map(next, (health) => store({ [id]: health })));
});
