import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { createDb } from "../db/index.ts";
import type { PickedJob, RunnerList } from "../durable-objects/router.ts";
import type { Env } from "../env.ts";
import { GitHubRateLimitError } from "../github/github-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import {
  fetchGroupAccess,
  type GroupAccess,
  runnerListKey,
  scopeKey,
} from "../github/github-runners.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { userCanReadRepo } from "../github/repos-api.ts";
import { type GitHubRunner, listRunners, type RunnerScope } from "../github/runners-api.ts";
import { log as baseLog } from "../log.ts";
import { call, type CallFailed } from "./call.ts";
import { RouterHost } from "./router.ts";
import { WorkerEnv } from "./worker-env.ts";

// How long a GitHub org's runner group access is reused before it's read again. Groups change
// rarely and take a few calls to read.
const GROUP_ACCESS_TTL_MS = 5 * 60_000;

// How long a machine owner's read access to a repo is reused before GitHub is asked again.
const OWNER_ACCESS_TTL_MS = 10 * 60_000;

// How old a runner list a pick accepts, so a push that starts many runs at once asks GitHub once
// rather than once per run. Short, since a runner's busy status decides whether it gets the job.
const PICK_RUNNER_LIST_TTL_MS = 5_000;

/** Whether a machine's owner can read the job's repo, or GitHub refused for its API limit. */
export type OwnerAccess = boolean | "rate_limited";

/** An org's runners with their group access. */
export interface OrgRunners {
  readonly runners: GitHubRunner[];
  readonly access: Map<number, GroupAccess>;
}

/** A runner list a pick read: none when GitHub couldn't be asked, and whether its limit was why. */
export interface PickRunners<A> {
  readonly list: Option.Option<A>;
  readonly rateLimited: boolean;
}

function isRateLimited(failed: CallFailed) {
  return failed.error instanceof GitHubRateLimitError;
}

/** An org's or repo's runner list, no older than `maxAge`. The dashboard and picks share one copy. */
export const checkedRunnerList = Effect.fn("router.runner_list")(function* (
  maxAge: number,
  installationId: number,
  scope: RunnerScope,
) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;

  async function read(): Promise<RunnerList> {
    return {
      runners: await listRunners(await appInstallationToken(env, installationId), scope),
      checkedAt: Date.now(),
    };
  }

  const key = runnerListKey(installationId, scope);

  return yield* call(() => host.caches.runnerLists.get(key, maxAge, read));
});

/**
 * Whether a machine's owner can read the job's repo, as the job's installation sees it. Reused
 * for OWNER_ACCESS_TTL_MS. No owner, or GitHub can't be asked: no, and the machine sits this job
 * out (nothing is cached, so the next pick asks again). `rate_limited` when GitHub refused for
 * the installation's API limit, so the pick can say why.
 */
export const ownerCanRead = Effect.fn("router.owner_can_read")(function* (
  machineId: string,
  ownerGithubId: Option.Option<number>,
  job: PickedJob,
) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;

  function unknown(failed: CallFailed): OwnerAccess {
    const rateLimited = isRateLimited(failed);

    host.log.warn("router.owner_access_unknown", "machine owner's repo access unknown", {
      machineId,
      repo: job.repo,
      rateLimited,
      error: failed.error,
    });

    return Match.value(rateLimited).pipe(
      Match.when(true, (): OwnerAccess => "rate_limited"),
      Match.orElse((): OwnerAccess => false),
    );
  }

  const unknownAccess = (failed: CallFailed) => Effect.succeed(failed).pipe(Effect.map(unknown));

  function asked(owner: number) {
    const key = `${job.installationId}:${job.repositoryId}:${owner}`;

    async function read() {
      return userCanReadRepo(await appInstallationToken(env, job.installationId), job.repo, owner);
    }

    return call(() => host.caches.ownerAccess.get(key, OWNER_ACCESS_TTL_MS, read)).pipe(
      Effect.map((allowed): OwnerAccess => allowed),
      Effect.catch(unknownAccess),
    );
  }

  const allowed = yield* Option.match(ownerGithubId, {
    onNone: () => Effect.succeed<OwnerAccess>(false),
    onSome: asked,
  });

  function skipped() {
    host.log.info("router.machine_skipped", "machine skipped: owner can't read repo", {
      machineId,
      repo: job.repo,
    });
  }

  Option.map(
    Option.liftPredicate(allowed, (access) => access === false),
    skipped,
  );

  return allowed;
});

// Logs a failed runner list read for a pick: rate limited when GitHub refused for the API limit.
function unavailable<A>(job: PickedJob) {
  return function logged(failed: CallFailed): PickRunners<A> {
    const rateLimited = isRateLimited(failed);

    baseLog.warn("github.runners_unavailable", "github runners unavailable", {
      workspaceId: job.workspaceId,
      installationId: job.installationId,
      repo: job.repo,
      rateLimited,
      error: failed.error,
    });

    return { list: Option.none(), rateLimited };
  };
}

// The org's runner group access by runner id, read again when a runner was added since.
const groupAccess = Effect.fn("router.group_access")(function* (
  installationId: number,
  org: string,
  runners: GitHubRunner[],
) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;

  async function fetched() {
    return fetchGroupAccess(await appInstallationToken(env, installationId), org, runners);
  }

  const read = () =>
    call(() => host.caches.groupAccess.get(installationId, GROUP_ACCESS_TTL_MS, fetched));

  const access = yield* read();
  const added = Effect.succeed(!runners.every((runner) => access.has(runner.id)));

  const forgot = Effect.succeed(installationId).pipe(
    Effect.map((id) => host.caches.groupAccess.forget(id)),
  );

  const again = yield* forgot.pipe(Effect.andThen(read), Effect.when(added));

  return Option.getOrElse(again, () => access);
});

/**
 * The job's org's self-hosted runners, read within the last few seconds, with their group access
 * (cached), or none when GitHub can't be reached: added runners then sit this pick out. A
 * personal account has none.
 */
export const orgRunners = Effect.fn("router.org_runners")(function* (job: PickedJob) {
  const env: Env = yield* WorkerEnv;
  const org = job.repo.split("/")[0]!;
  const none: OrgRunners = { runners: [], access: new Map() };

  function listed({ runners, access }: OrgRunners): PickRunners<OrgRunners> {
    return { list: Option.some({ runners, access }), rateLimited: false };
  }

  const orgList = Effect.gen(function* () {
    const { runners } = yield* checkedRunnerList(PICK_RUNNER_LIST_TTL_MS, job.installationId, {
      kind: "org",
      org,
    });

    const access = yield* groupAccess(job.installationId, org, runners);

    return { runners, access };
  });

  const read = Effect.gen(function* () {
    // A personal account has no org runners, only repo runners (repoRunners).
    const scope = yield* call(() =>
      installationRunnerScope(createDb(env.DB), job.installationId, job.repo),
    );

    return yield* Match.value(scope.kind).pipe(
      Match.when("repo", () => Effect.succeed(none)),
      Match.orElse(() => orgList),
    );
  });

  const failed = (cause: CallFailed) =>
    Effect.succeed(cause).pipe(Effect.map(unavailable<OrgRunners>(job)));

  return yield* read.pipe(Effect.map(listed), Effect.catch(failed));
});

/** The runners registered on the job's own repo, read within the last few seconds. */
export const repoRunners = Effect.fn("router.repo_runners")(function* (job: PickedJob) {
  function listed({ runners }: RunnerList): PickRunners<GitHubRunner[]> {
    return { list: Option.some(runners), rateLimited: false };
  }

  const failed = (cause: CallFailed) =>
    Effect.succeed(cause).pipe(Effect.map(unavailable<GitHubRunner[]>(job)));

  return yield* checkedRunnerList(PICK_RUNNER_LIST_TTL_MS, job.installationId, {
    kind: "repo",
    repo: job.repo,
  }).pipe(Effect.map(listed), Effect.catch(failed));
});

/** An org's or repo's runner list no older than `maxAge`, or none when GitHub can't be asked. */
export const githubRunnerList = Effect.fn("router.github_runners")(function* (
  installationId: number,
  scope: RunnerScope,
  maxAge: number,
) {
  const host = yield* RouterHost;

  function missing(failed: CallFailed) {
    host.log.warn("github.runners_unavailable", "github runners unavailable", {
      installationId,
      scope: scopeKey(scope),
      error: failed.error,
    });

    return Option.none<RunnerList>();
  }

  const warned = (failed: CallFailed) => Effect.succeed(failed).pipe(Effect.map(missing));

  return yield* checkedRunnerList(maxAge, installationId, scope).pipe(
    Effect.map(Option.some),
    Effect.catch(warned),
  );
});
