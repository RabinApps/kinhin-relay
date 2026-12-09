import { Effect, Option, Schema } from "effect";

// The queue message for one verified GitHub delivery. The ingress Worker builds it and the API
// Worker's queue consumer reads it.
//
// It carries only the fields Kinhin Relay acts on, never the raw payload: a Cloudflare Queues
// message is capped at 128 KB, and GitHub payloads can be much larger. Add a field here when the
// consumer needs it.

export interface WorkflowJob {
  id: number;
  runId: number;
  runAttempt: number;
  name: string;
  workflowName: string | null;
  status: string;
  conclusion: string | null;
  labels: string[];
  headBranch: string | null;
  headSha: string;
  runnerName: string | null;
  // GitHub's id for the runner that took the job, or null before one did. Absent on messages from
  // an ingress that predates it.
  runnerId?: number | null;
  createdAt: string;
  // Absent on messages from an ingress that predates them.
  startedAt?: string | null;
  completedAt?: string | null;
  // The runner's group once one took the job. GitHub-hosted runners report "GitHub Actions".
  runnerGroupName?: string | null;
  // Whether any of the job's own steps started, past GitHub's "Set up job". False when the job
  // ended in setup (its runner never got going); null when GitHub sent no steps.
  ranSteps?: boolean | null;
  // The job's steps, on `completed` only, for trace export (apps/api/src/telemetry). Absent on
  // other actions and from an ingress that predates them.
  steps?: JobStep[];
}

export interface JobStep {
  name: string;
  number: number;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

// A workflow run (one attempt), for the Runs page: what started it and how it ended. Every action
// (requested, completed) carries the whole run, so the newest `updatedAt` wins. The ingress drops
// `in_progress`.
export interface WorkflowRun {
  id: number;
  runAttempt: number;
  workflowName: string | null;
  // The workflow's id and file path (.github/workflows/ci.yml).
  workflowId: number | null;
  workflowPath: string | null;
  // The repo's default branch.
  defaultBranch: string | null;
  // The commit or PR title GitHub shows for the run.
  displayTitle: string | null;
  // What triggered it: push, pull_request, schedule, workflow_dispatch, and so on.
  event: string;
  // Who started this attempt (the re-runner on a re-run), else who started the run.
  actorLogin: string | null;
  // Who started the run (`actor`) and this attempt (`triggering_actor`), by GitHub account id.
  startedBy: { id: number | null; login: string } | null;
  triggeredBy: { id: number | null; login: string } | null;
  headBranch: string | null;
  // Who owns the repo the head branch is on: a fork's owner for a pull request from a fork,
  // whose run lists no pull request. Absent from messages queued before it was added.
  headOwner?: string | null;
  headSha: string;
  // The first open pull request for the head commit, if any (never one from a fork).
  pullRequestNumber: number | null;
  // The head commit's message, to spot a coding agent's trailer. Read, never stored.
  headCommitMessage: string | null;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
  runStartedAt: string | null;
  updatedAt: string;
}

// A pull request whose title or head commit changed, for the App's PR title check run.
export interface PullRequest {
  number: number;
  title: string;
  // The description, "" when it has none.
  body: string;
  headSha: string;
  // For an `edited` action, the fields that changed, as GitHub names them ("title", "body").
  // Null for other actions.
  changed: string[] | null;
  // When it opened, merged and closed, and GitHub's updated_at, as ISO strings (null when not).
  openedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  updatedAt: string | null;
  // Read from deliveries since #1014, so optional: messages queued before then lack them.
  // The login of the account that opened it, and of its first assignee (who asked, when an agent's
  // account opened it).
  author?: string | null;
  assignee?: string | null;
  // Its branch and the branch it merges into.
  headRef?: string | null;
  baseRef?: string | null;
  // Its size when delivered: lines added and deleted, and files changed.
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
}

export interface InstallationRepo {
  id: number;
  fullName: string;
  private: boolean;
}

// The installation as GitHub describes it on installation events, so the consumer can keep each
// connected org's status current (account, suspension, which repos the App sees).
export interface InstallationSummary {
  id: number;
  account: { id: number; login: string; type: string } | null;
  repositorySelection: "all" | "selected";
  suspendedAt: string | null;
  // What the account granted, by GitHub's permission name ("pull_requests": "write"). Null when
  // the event didn't say, and absent from messages queued before it was added.
  permissions?: Record<string, string> | null;
}

// Which GitHub App the delivery came from. Absent means the main Kinhin Relay App; "checks" is the
// separate, opt-in Kinhin Relay Checks App (lint check runs) and "spend" the opt-in Kinhin Relay
// Spend App (org billing). Each posts to its own webhook path.
export type WebhookApp = "checks" | "spend";

// A check suite GitHub asks an App to run, on a push or a "Re-run all checks" click.
export interface CheckSuite {
  id: number;
  headSha: string;
  headBranch: string | null;
  // Open pull requests whose head is this commit, by number. Empty for forks and plain pushes.
  pullRequests: number[];
}

interface Base {
  app?: WebhookApp;
  // X-GitHub-Delivery. Unique per delivery; a manual redelivery reuses it.
  deliveryId: string;
  action: string | null;
  installationId: number | null;
  // When the ingress Worker accepted the delivery, so the consumer can tell how long it waited.
  receivedAt: string;
}

export type WebhookMessage =
  | (Base & {
      event: "workflow_job";
      repository: { id: number; fullName: string };
      job: WorkflowJob;
    })
  | (Base & {
      event: "workflow_run";
      repository: { id: number; fullName: string };
      run: WorkflowRun;
    })
  | (Base & {
      event: "installation";
      installation: InstallationSummary | null;
      repositories: InstallationRepo[];
      // The GitHub user who acted: on `created`, whoever installed the App (its workspace's owner).
      senderId?: number | null;
    })
  | (Base & {
      event: "installation_repositories";
      installation: InstallationSummary | null;
      added: InstallationRepo[];
      removed: InstallationRepo[];
    })
  // A repo the installation can see was created, renamed, made public or private, transferred,
  // deleted, and so on. For "All repositories" installs it is the only event that reports new repos.
  | (Base & { event: "repository"; repository: InstallationRepo })
  | (Base & {
      event: "pull_request";
      repository: { id: number; fullName: string };
      pullRequest: PullRequest;
    })
  | (Base & {
      event: "check_suite";
      repository: { id: number; fullName: string };
      checkSuite: CheckSuite;
    })
  // Someone revoked the App's authorization to act as them (GitHub › Settings › Applications), so
  // their sign-in tokens stop working. GitHub sends it to every App whatever it subscribes to; it
  // has no installation. The only action is `revoked`.
  | (Base & { event: "github_app_authorization"; senderId: number });

// The pull_request actions that give a PR a new title, description or head commit, and `closed`,
// which says whether and when it merged. `edited` counts only when the title or description
// changed (not the base branch).
const PULL_REQUEST_ACTIONS = new Set(["opened", "reopened", "synchronize", "edited", "closed"]);

// The check_suite actions that ask the App to run its checks. `completed` is only a report.
const CHECK_SUITE_ACTIONS = new Set(["requested", "rerequested"]);

// Delivery → queue message, or null when Kinhin Relay doesn't act on this event (or the body isn't
// JSON, or is missing what it needs). `body` is the delivery's JSON as GitHub sent it. Never throws.
export function toWebhookMessage(
  event: string,
  deliveryId: string,
  body: string,
  receivedAt = new Date().toISOString(),
): WebhookMessage | null {
  const read = readPayload(body);

  if (Option.isNone(read)) return null;
  const payload = read.value;

  const base: Base = {
    deliveryId,
    action: payload.action ?? null,
    installationId: payload.installation?.id ?? null,
    receivedAt,
  };

  switch (event) {
    case "workflow_job": {
      const job = payload.workflow_job;
      const repo = payload.repository;

      if (!job || !repo || job.id == null || repo.full_name == null) return null;
      const labels = present(job.labels);

      if (skippedElsewhere(job, labels)) return null;

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        job: {
          id: job.id,
          runId: Number(job.run_id),
          runAttempt: job.run_attempt ?? 1,
          name: job.name ?? "",
          workflowName: job.workflow_name ?? null,
          status: job.status ?? "",
          conclusion: job.conclusion ?? null,
          labels,
          headBranch: job.head_branch ?? null,
          headSha: job.head_sha ?? "",
          // GitHub sends "" for both when a job ended before any runner took it (cancelled while
          // queued): no runner, not one named "".
          runnerName: job.runner_name || null,
          runnerId: job.runner_id != null && job.runner_id > 0 ? job.runner_id : null,
          runnerGroupName: job.runner_group_name || null,
          createdAt: job.created_at ?? "",
          // GitHub sets started_at before any runner takes the job, so a job still waiting for a
          // busy runner would read as running. It has started once a runner has it.
          startedAt: job.runner_name ? (job.started_at ?? null) : null,
          completedAt: job.completed_at ?? null,
          ranSteps: ranSteps(job.steps),
          ...(job.status === "completed" && { steps: jobSteps(job.steps) }),
        },
      };
    }

    case "workflow_run": {
      const run = payload.workflow_run;
      const repo = payload.repository;

      // `in_progress` only says the run started, which its jobs say too (the Runs page reads it from
      // them), and GitHub sends it more than once per run.
      if (base.action === "in_progress") return null;

      if (!run || !repo || run.id == null || repo.full_name == null) return null;
      const actor = run.triggering_actor ?? run.actor;

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        run: {
          id: run.id,
          runAttempt: run.run_attempt ?? 1,
          workflowName: run.name ?? null,
          workflowId: run.workflow_id ?? null,
          workflowPath: run.path ?? null,
          defaultBranch: repo.default_branch ?? null,
          displayTitle: run.display_title ?? null,
          event: run.event ?? "",
          actorLogin: actor?.login ?? null,
          startedBy: githubActor(run.actor),
          triggeredBy: githubActor(run.triggering_actor) ?? githubActor(run.actor),
          headBranch: run.head_branch ?? null,
          headOwner: run.head_repository?.owner?.login ?? null,
          headSha: run.head_sha ?? "",
          pullRequestNumber: present(run.pull_requests)[0]?.number ?? null,
          headCommitMessage: run.head_commit?.message ?? null,
          status: run.status ?? "",
          conclusion: run.conclusion ?? null,
          htmlUrl: run.html_url ?? null,
          runStartedAt: run.run_started_at ?? null,
          updatedAt: run.updated_at ?? base.receivedAt,
        },
      };
    }

    case "installation":
      return {
        ...base,
        event,
        installation: installationSummary(payload.installation),
        repositories: repos(payload.repositories),
        senderId: payload.sender?.id ?? null,
      };
    case "installation_repositories":
      return {
        ...base,
        event,
        // The new selection comes at the top level of this event.
        installation: installationSummary(payload.installation, payload.repository_selection),
        added: repos(payload.repositories_added),
        removed: repos(payload.repositories_removed),
      };
    case "github_app_authorization": {
      const senderId = payload.sender?.id;

      if (senderId == null) return null;

      return { ...base, event, senderId };
    }

    case "repository": {
      const [repo] = repos([payload.repository]);

      if (!repo) return null;

      return { ...base, event, repository: repo };
    }

    case "pull_request": {
      const pr = payload.pull_request;
      const repo = payload.repository;
      const headSha = pr?.head?.sha;

      if (
        !base.action ||
        !PULL_REQUEST_ACTIONS.has(base.action) ||
        !pr ||
        !repo ||
        pr.number == null ||
        pr.title == null ||
        headSha == null ||
        repo.full_name == null
      )
        return null;

      const changed = base.action === "edited" ? Object.keys(payload.changes ?? {}) : null;

      // The checks read only the title and description, so other edits (the base branch) are dropped.
      if (changed && !changed.includes("title") && !changed.includes("body")) return null;

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        pullRequest: {
          number: pr.number,
          title: pr.title,
          body: pr.body ?? "",
          headSha,
          changed,
          openedAt: pr.created_at ?? null,
          mergedAt: pr.merged_at ?? null,
          closedAt: pr.closed_at ?? null,
          updatedAt: pr.updated_at ?? null,
          author: pr.user?.login ?? null,
          assignee: present(pr.assignees)[0]?.login ?? null,
          headRef: pr.head?.ref ?? null,
          baseRef: pr.base?.ref ?? null,
          additions: pr.additions ?? null,
          deletions: pr.deletions ?? null,
          changedFiles: pr.changed_files ?? null,
        },
      };
    }

    case "check_suite": {
      const suite = payload.check_suite;
      const repo = payload.repository;

      if (
        !base.action ||
        !CHECK_SUITE_ACTIONS.has(base.action) ||
        !suite ||
        !repo ||
        suite.id == null ||
        suite.head_sha == null ||
        repo.full_name == null
      )
        return null;

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        checkSuite: {
          id: suite.id,
          headSha: suite.head_sha,
          headBranch: suite.head_branch ?? null,
          pullRequests: present(present(suite.pull_requests).map((pr) => pr.number)),
        },
      };
    }

    default:
      return null;
  }
}

// GitHub's payloads are read leniently: a field that's missing, null or of another type than
// expected reads as absent, so a payload GitHub adds to or trims still makes a message. The fields
// Kinhin Relay can't do without are checked where the message is built.
const orNull = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(
    Schema.NullOr(schema).pipe(Schema.catchDecoding(() => Effect.succeed(Option.some(null)))),
  );

// A list whose items that don't fit read as null, to be dropped with `present`.
const listOf = <S extends Schema.Top>(item: S) => orNull(Schema.Array(orNullItem(item)));

const orNullItem = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.catchDecoding(() => Effect.succeed(Option.some(null))));

const Text = orNull(Schema.String);
const Count = orNull(Schema.Number);

const Actor = Schema.Struct({ id: Count, login: Text });

const Account = Schema.Struct({ id: Count, login: Text, type: Text });

const Installation = Schema.Struct({
  id: Count,
  account: orNull(Account),
  repository_selection: Text,
  suspended_at: Text,
  permissions: orNull(Schema.Record(Schema.String, orNullItem(Schema.String))),
});

const Repo = Schema.Struct({
  id: Count,
  full_name: Text,
  private: orNull(Schema.Boolean),
  default_branch: Text,
});

const Step = Schema.Struct({
  name: Text,
  number: Count,
  conclusion: Text,
  started_at: Text,
  completed_at: Text,
});

type Step = typeof Step.Type;

const Job = Schema.Struct({
  id: Count,
  run_id: Count,
  run_attempt: Count,
  name: Text,
  workflow_name: Text,
  status: Text,
  conclusion: Text,
  labels: listOf(Schema.String),
  head_branch: Text,
  head_sha: Text,
  runner_name: Text,
  runner_id: Count,
  runner_group_name: Text,
  created_at: Text,
  started_at: Text,
  completed_at: Text,
  steps: listOf(Step),
});

const Run = Schema.Struct({
  id: Count,
  run_attempt: Count,
  name: Text,
  workflow_id: Count,
  path: Text,
  display_title: Text,
  event: Text,
  actor: orNull(Actor),
  triggering_actor: orNull(Actor),
  head_branch: Text,
  head_repository: orNull(Schema.Struct({ owner: orNull(Schema.Struct({ login: Text })) })),
  head_sha: Text,
  pull_requests: listOf(Schema.Struct({ number: Count })),
  head_commit: orNull(Schema.Struct({ message: Text })),
  status: Text,
  conclusion: Text,
  html_url: Text,
  run_started_at: Text,
  updated_at: Text,
});

const PullRequestBody = Schema.Struct({
  number: Count,
  title: Text,
  body: Text,
  head: orNull(Schema.Struct({ sha: Text, ref: Text })),
  base: orNull(Schema.Struct({ ref: Text })),
  created_at: Text,
  merged_at: Text,
  closed_at: Text,
  updated_at: Text,
  user: orNull(Actor),
  assignees: listOf(Actor),
  additions: Count,
  deletions: Count,
  changed_files: Count,
});

const Suite = Schema.Struct({
  id: Count,
  head_sha: Text,
  head_branch: Text,
  pull_requests: listOf(Schema.Struct({ number: Count })),
});

// The parts of a delivery any event reads. Each event fills only its own.
const Payload = Schema.Struct({
  action: Text,
  installation: orNull(Installation),
  sender: orNull(Actor),
  repository: orNull(Repo),
  repositories: listOf(Repo),
  repositories_added: listOf(Repo),
  repositories_removed: listOf(Repo),
  repository_selection: Text,
  workflow_job: orNull(Job),
  workflow_run: orNull(Run),
  pull_request: orNull(PullRequestBody),
  // Only its keys matter: the fields an `edited` action changed.
  changes: orNull(Schema.Record(Schema.String, Schema.Json)),
  check_suite: orNull(Suite),
});

const readPayload = Schema.decodeUnknownOption(Schema.fromJsonString(Payload));

// The values a list holds, without the ones that didn't fit or were missing.
function present<T>(items: readonly (T | null | undefined)[] | null | undefined): T[] {
  return (items ?? []).filter((item): item is T => item != null);
}

function installationSummary(
  value: typeof Installation.Type | null | undefined,
  selection?: string | null,
): InstallationSummary | null {
  if (value?.id == null) return null;

  const account =
    value.account?.login == null
      ? null
      : {
          id: Number(value.account.id),
          login: value.account.login,
          type: value.account.type ?? "User",
        };

  const picked = selection ?? value.repository_selection;

  return {
    id: value.id,
    account,
    repositorySelection: picked === "selected" ? "selected" : "all",
    suspendedAt: value.suspended_at ?? null,
    permissions: value.permissions
      ? Object.fromEntries(
          Object.entries(value.permissions).filter(
            (entry): entry is [string, string] => entry[1] != null,
          ),
        )
      : null,
  };
}

function repos(
  value: readonly (typeof Repo.Type | null | undefined)[] | null | undefined,
): InstallationRepo[] {
  return present(value).flatMap((repo) =>
    repo.id == null || repo.full_name == null
      ? []
      : [{ id: repo.id, fullName: repo.full_name, private: repo.private === true }],
  );
}

// A job GitHub skipped (its `if:` was false, or a job it needs failed) that never asked for a
// Kinhin Relay runner. It never ran and every report leaves skipped jobs out, so it isn't worth a
// queue message or a row. Jobs with no labels stay: a relay that couldn't route leaves its
// dependents skipped with no labels, and Activity names them. The label rules match the API's
// usesKinhinRelay, routeIdFromLabels, routingLabelFromLabels and CONTAINER_LABEL.
function skippedElsewhere(job: typeof Job.Type, labels: string[]) {
  if (job.status !== "completed" || job.conclusion !== "skipped" || labels.length === 0)
    return false;

  return !labels.some((label) => {
    const lower = label.toLowerCase();

    return lower === "kinhin-relay" || lower.startsWith("kinhin-relay-") || lower.startsWith("rr-");
  });
}

function githubActor(
  value: typeof Actor.Type | null | undefined,
): { id: number | null; login: string } | null {
  if (!value?.login) return null;

  return { id: value.id ?? null, login: value.login };
}

// Steps kept per job and characters per step name, so one job never comes near the 128 KB message
// cap. GitHub allows 1,000 steps; real jobs have tens.
const MAX_STEPS = 300;
const MAX_STEP_NAME = 200;

type Steps = readonly (Step | null | undefined)[] | null | undefined;

/** A completed job's steps, compacted for the queue message. */
function jobSteps(steps: Steps): JobStep[] {
  return present(steps)
    .slice(0, MAX_STEPS)
    .map((step) => ({
      name: (step.name ?? "").slice(0, MAX_STEP_NAME),
      number: step.number ?? 0,
      conclusion: step.conclusion ?? null,
      startedAt: step.started_at ?? null,
      completedAt: step.completed_at ?? null,
    }));
}

// The steps GitHub adds to every job around its own: setting up the runner and tearing it down.
const RUNNER_STEPS = new Set(["Set up job", "Complete job"]);

/**
 * Whether a job's own steps started: one besides GitHub's setup and teardown has a start time and
 * wasn't skipped. Null without steps.
 */
export function ranSteps(steps: Steps): boolean | null {
  if (!steps || steps.length === 0) return null;

  return present(steps).some(
    (step) =>
      !RUNNER_STEPS.has(String(step.name)) &&
      step.started_at != null &&
      step.conclusion !== "skipped",
  );
}
