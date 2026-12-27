// What Relay needs of a forge other than GitHub. Each one has a client (gitea.ts, gitlab.ts) that
// speaks the server's own API; everything after it (recording jobs, routing, sending a job to a
// machine) is shared and lives in this folder too.
import type { ForgeId, ForgeRunner } from "@kinhin-relay/machine-protocol";

/** What a connection covers: one repository, an organization (GitLab: a group), or the server. */
export type ForgeScope = {
  kind: "repository" | "organization" | "server";
  /** The repository's full name or the organization's name. Empty for the server. */
  name: string;
};

/** A connection with its secrets opened, for a client to call its server with. */
export interface OpenConnection {
  id: string;
  workspaceId: string;
  forge: ForgeId;
  /** With no trailing slash. */
  serverUrl: string;
  scope: ForgeScope;
  token: string;
}

export interface ForgeRepo {
  /** The forge's id for it, unchanged by a rename. */
  externalId: string;
  /** owner/name, or a GitLab project's full path. */
  fullName: string;
  /** False unless the forge says it's private: a machine never runs a public repository's job. */
  private: boolean;
  url: string;
}

/** One job as its forge describes it. */
export interface ForgeJob {
  /** Unique within the connection, so prefixed with the repository's id where needed. */
  externalId: string;
  runExternalId: string;
  /** Counts from 1, and grows when the same run is run again. */
  runAttempt: number;
  repo: ForgeRepo;
  name: string;
  workflow: string | null;
  status: "queued" | "in_progress" | "completed";
  /** In GitHub's words: success, failure, cancelled, skipped or timed_out. Null until it ends. */
  conclusion: string | null;
  /** What the job asks for: `runs-on` labels, or GitLab tags. */
  labels: string[];
  runnerName: string | null;
  headBranch: string | null;
  headSha: string;
  /** ISO times. */
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  url: string;
  runUrl: string;
}

/** What a webhook means to Relay. */
export type ForgeEvent =
  | { kind: "job"; job: ForgeJob }
  // Something that starts jobs happened (a push, a pull request), on a forge that doesn't send job
  // webhooks: look for waiting relay jobs. With a `job`, the webhook was about that one job but left
  // out what it asks for (`labels` is empty): pass it to `completeJob` instead of scanning.
  | { kind: "scan"; job?: ForgeJob };

/** What the relay job was asked, read from the job itself once Relay's runner claimed it. */
export interface RelayRequest {
  /** The repository's full name, as the forge says in the job. */
  repo: string;
  runExternalId: string;
  runAttempt: number;
  workflow: string | null;
  jobName: string;
  /** The relay step's inputs: `machine`, `fallback`, `cpus`. Names are lowercase. */
  inputs: Record<string, string>;
  /** The login of whoever started the run. */
  startedBy: string | null;
}

/** Relay's answer: the label the real job runs on, or why there is none. */
export type RelayAnswer = { runner: string } | { error: string };

export interface ServerCheck {
  version: string | null;
  /** The scope as the forge spells it. */
  scope: ForgeScope;
}

/**
 * A connection problem the person who connects can fix, such as a token with too few rights or a
 * server that's too old. The message is shown to them.
 */
export class ForgeProblem extends Error {}

export interface ForgeClient {
  /** Checks the address, token, rights and version. Throws ForgeProblem. */
  check(): Promise<ServerCheck>;
  /** Adds the webhook and returns its id. `secret` is what verifyWebhook gets later. */
  addWebhook(url: string, secret: string): Promise<string>;
  /** Removes it. One that's already gone is fine. */
  removeWebhook(id: string): Promise<void>;
  /** A repository by full name, or null when the token can't see it. */
  repo(fullName: string): Promise<ForgeRepo | null>;
  /**
   * The queued jobs in the scope that ask for this label. Finds jobs whose webhook was lost, and
   * every job on a forge that sends none.
   */
  waitingJobs(label: string): Promise<ForgeJob[]>;
  /**
   * The job of a `scan` event as it is now, labels included. Null when it's gone or isn't queued
   * yet. Only on a forge whose webhooks leave labels out (GitLab).
   */
  completeJob?(job: ForgeJob): Promise<ForgeJob | null>;
  /**
   * Claims a queued relay job as a one-job runner, asks `decide` for the answer, and ends the job
   * with it: passed with the runner's label, or failed with the reason in its log. `decide` gets
   * what the claimed job itself says, since the forge chooses which relay job the runner is given.
   * Returns "none" when the forge offers no job in time (another delivery answered it).
   */
  answerRelayJob(
    job: ForgeJob,
    decide: (request: RelayRequest) => Promise<RelayAnswer>,
  ): Promise<"answered" | "none">;
  /**
   * Registers a runner that takes one job on `label` from this repository and nothing else, for a
   * machine to start.
   */
  createRunner(repo: string, runner: { name: string; label: string }): Promise<ForgeRunner>;
  /** Removes a runner that never took its job. One that's already gone is fine. */
  removeRunner(repo: string, runner: { id: string }): Promise<void>;
  /**
   * Whether the job is still queued, so another machine may take it. `label` is what the job runs
   * on: Forgejo looks up waiting jobs by label only.
   */
  isQueued(job: {
    repo: string;
    externalId: string;
    runExternalId: string;
    label: string;
  }): Promise<boolean>;
}

/** The parts of a forge that need no connection opened. */
export interface Forge {
  id: ForgeId;
  /** Its product name, such as "GitLab". */
  name: string;
  client(connection: OpenConnection): ForgeClient;
  /** Whether the delivery was signed with the connection's secret. */
  verifyWebhook(headers: Headers, body: string, secret: string): Promise<boolean>;
  /** What a verified delivery means, or null for one Relay ignores. */
  readWebhook(headers: Headers, body: string, connection: { serverUrl: string }): ForgeEvent | null;
}
