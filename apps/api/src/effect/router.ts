import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { HostedProviderId } from "@kinhin-relay/providers";
import type { Recent } from "../recent.ts";
import type { StartBudget } from "../providers/connections/boat-limits.ts";
import type { GroundboxReading } from "../providers/connections/groundbox-account.ts";
import type { BlacksmithMinutes } from "../providers/minutes/blacksmith-minutes.ts";
import type { ChecklaneMinutes } from "../providers/minutes/checklane-minutes.ts";
import type { Env } from "../env.ts";
import { GitHubRateLimitError } from "../github/github-api.ts";
import { installationTokenWithExpiry } from "../github/github-app.ts";
import type { SharedTokenAnswer } from "../github/workspace-token.ts";
import { type GroupAccess } from "../github/github-runners.ts";
import { log as baseLog } from "../log.ts";
import type { RunnerList } from "../durable-objects/router.ts";
import { call, type CallFailed } from "./call.ts";
import { WorkerEnv } from "./worker-env.ts";

/** What the Router keeps in memory while it's awake (src/recent.ts). */
export interface RouterCaches {
  // Which hosted providers' GitHub Apps each installation's org has, by installation id.
  readonly providerApps: Recent<number, Option.Option<HostedProviderId[]>>;
  // Whether each workspace skips runners that aren't working.
  readonly skipSetting: Recent<string, boolean>;
  // Each org's or repo's runner list by `<installation>:<scope key>`.
  readonly runnerLists: Recent<string, RunnerList>;
  // Each org's runner group access by installation id.
  readonly groupAccess: Recent<number, Map<number, GroupAccess>>;
  // Whether a machine owner can read a repo, by `<installation>:<repo id>:<owner GitHub id>`.
  readonly ownerAccess: Recent<string, boolean>;
  // Each account's provider spend this month by `<installation>:<provider>`, so a burst of jobs
  // doesn't read D1 for every pick.
  readonly spend: Recent<string, { account: string; spentUsd: number }>;
  readonly freeMinutes: Recent<string, BlacksmithMinutes>;
  readonly checklaneMinutes: Recent<number, ChecklaneMinutes>;
  // Boat's job starts left, from the workspace's Boat connection.
  readonly boatStarts: StartBudget;
  // Groundbox's account (free minutes, holds), from the workspace's connection.
  readonly groundbox: Recent<string, GroundboxReading>;
}

/** What the Router object lends its Effect work: its logger, caches, runner lists and line. */
export class RouterHost extends Context.Service<
  RouterHost,
  {
    readonly log: ReturnType<typeof baseLog.with>;
    // The workspace the object is named for.
    readonly workspaceId: Option.Option<string>;
    readonly caches: RouterCaches;
    // Runs `run` with no other request let into the object (blockConcurrencyWhile).
    readonly exclusive: <A>(run: () => Promise<A>) => Promise<A>;
  }
>()("api/RouterHost") {}

type RateLimited = CallFailed & { readonly error: GitHubRateLimitError };

function rateLimited(failed: CallFailed): failed is RateLimited {
  return failed.error instanceof GitHubRateLimitError;
}

function limitAnswer(failed: RateLimited): SharedTokenAnswer {
  const { retryAfter, message } = failed.error;

  return { rateLimited: true, retryAfter, message };
}

/**
 * The installation's GitHub token with when it expires. A refusal for the App's token limit comes
 * back as an answer, since an error's class doesn't survive the call; other failures fail.
 */
export const installationTokenAnswer = Effect.fn("router.installation_token")(function* (
  installationId: number,
) {
  const env: Env = yield* WorkerEnv;

  function answered({ token, expiresAt }: { token: string; expiresAt: number }): SharedTokenAnswer {
    return { token, expiresAt };
  }

  const limited = (failed: RateLimited) => Effect.succeed(limitAnswer(failed));

  return yield* call(() => installationTokenWithExpiry(env, installationId)).pipe(
    Effect.map(answered),
    Effect.catchIf(rateLimited, limited),
  );
});
