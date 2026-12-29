import { PRODUCT_NAME } from "@kinhin-relay/brand";
// The forge events queue's consumer: records each job of a connected Gitea, Forgejo or GitLab
// server, answers its relay jobs, and hands a routed job to its machine. The GitHub counterpart is
// src/ingest/webhook-queue.ts, whose tables, Router and MachineLink this shares: a job here has the
// same shape once its ids are local (src/forges/refs.ts).
//
// Delivery is at least once and unordered, so everything is keyed on the job's own state.
import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { parseLabels, routeIdFromLabels } from "../routing/routing.ts";
import { relayInputs } from "@kinhin-relay/runner-order";
import { and, eq, gt, isNotNull, lt, ne, notExists, sql } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { upsertRepositories } from "../github/repositories.ts";
import { findInstallation } from "../github/installations.ts";
import { recordJobTiming } from "../ingest/job-timings.ts";
import { recordWorkflowJob } from "../ingest/jobs.ts";
import { dispatchRoute } from "../ingest/webhook-queue.ts";
import { evaluateFlag, flagTargeting } from "../flags.ts";
import { log } from "../log.ts";
import { MAX_ATTEMPTS, retryDelaySeconds } from "../queue-retry.ts";
import { recordPick } from "../routing/route-decisions.ts";
import { type JobContext, NO_RUNNER, relayTarget } from "../routing/routing.ts";
import { noteConnection, openClient, openConnection } from "./connections.ts";
import { enqueueForgeEvent, type ForgeMessage, RELAY_LABEL } from "./events.ts";
import { eachOf } from "./gitlab-api.ts";
import { localId } from "./refs.ts";
import {
  type ForgeClient,
  type ForgeJob,
  ForgeProblem,
  type ForgeRepo,
  type OpenConnection,
  type RelayAnswer,
  type RelayRequest,
} from "./types.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

/** An open connection, its client, and the installation its workspace's jobs are kept under. */
interface Work {
  env: Env;
  db: Db;
  connection: OpenConnection;
  client: ForgeClient;
  installationId: number;
}

// How long after a relay job is answered to look for the job it routed, in case its webhook never
// comes. A Forgejo server sends none, so there the look is what finds it.
const LOOK_SECONDS = { forgejo: 2, gitea: 30, gitlab: 30 } as const;
const LOOKS = 5;

// Which routes the 15-minute scan looks for: old enough that their job should have started.
const ROUTE_SETTLES_MS = 5 * 60_000;
const ROUTE_LOOKED_FOR_MS = 24 * 60 * 60_000;
const MAX_ROUTES = 200;

// Jobs one scan takes on.
const MAX_JOBS = 50;

/** Handles one batch. Each message is acked or retried on its own. Never throws. */
export async function handleForgeEventBatch(batch: MessageBatch<ForgeMessage>, env: Env) {
  await Promise.all(batch.messages.map((message) => handle(env, message)));
}

async function handle(env: Env, message: Message<ForgeMessage>) {
  const { connectionId, kind } = message.body;
  const db = createDb(env.DB);

  try {
    await processForgeEvent(env, message.body);
    message.ack();
  } catch (error) {
    // Only a ForgeProblem's words are for people; anything else may quote the server.
    if (error instanceof ForgeProblem)
      await noteConnection(db, connectionId, { error: error.message }).catch(() => {});

    log.warn("forge.event_failed", "forge event failed", {
      connectionId,
      kind,
      attempts: message.attempts,
      error: errorMessage(error),
    });

    if (message.attempts >= MAX_ATTEMPTS) message.ack();
    else message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }
}

/** Does one message's work. Throws to have it tried again. */
export async function processForgeEvent(env: Env, message: ForgeMessage) {
  const db = createDb(env.DB);
  const open = await openConnection(env, db, message.connectionId);

  // Disconnected since.
  if (!open) return;

  const { connection } = open;

  const workspace = await flaggedWorkspace(env, db, connection.id);

  if (!workspace) return;

  const client = await openClient(env, connection);
  const work: Work = { env, db, connection, client, installationId: workspace.installationId };

  switch (message.kind) {
    case "job":
      return processJob(work, message.job);
    case "complete": {
      const job = await client.completeJob?.(message.job);

      return job ? processJob(work, job) : undefined;
    }

    case "scan":
      return scan(work, message);
  }
}

/**
 * The connection's workspace, or null while the `forges` flag is off for it: turning the flag off
 * stops its jobs too. A rule for people counts the person who connected the server.
 */
async function flaggedWorkspace(env: Env, db: Db, connectionId: string) {
  const [row] = await db
    .select({ workspace: schema.workspace, user: schema.user })
    .from(schema.forgeConnection)
    .innerJoin(schema.workspace, eq(schema.workspace.id, schema.forgeConnection.workspaceId))
    .leftJoin(schema.user, eq(schema.user.id, schema.forgeConnection.createdBy))
    .where(eq(schema.forgeConnection.id, connectionId))
    .limit(1);

  if (!row) return null;

  const targeting = flagTargeting({
    workspace: row.workspace,
    ...(row.user && { user: row.user }),
  });

  return (await evaluateFlag(env.FLAGS, "forges", targeting)) ? row.workspace : null;
}

async function scan(work: Work, message: Extract<ForgeMessage, { kind: "scan" }>) {
  const { env, db, client, connection } = work;
  const { label, looks = 0 } = message;
  const jobs = await client.waitingJobs(label);

  await noteConnection(db, connection.id, { error: null });

  // Relay jobs first come up a moment after the push that starts them, so an empty look is repeated.
  if (jobs.length === 0 && looks > 1)
    await enqueueForgeEvent(env, { ...message, looks: looks - 1 }, 5 * (LOOKS - looks + 1));

  // The rest are found by the next scan.
  const results = await eachOf(jobs.slice(0, MAX_JOBS), (job) =>
    Promise.allSettled([processJob(work, job)]),
  );

  const failed = results.flat().find((result) => result.status === "rejected");

  if (failed) throw failed.reason;
}

const refOf = (
  { db, connection }: Work,
  kind: "repository" | "run" | "job",
  externalId: string,
  url: string,
) => localId(db, { connectionId: connection.id, kind, externalId, url });

/** The repository's local id, with its name and visibility stored as the forge has them now. */
async function storeRepo(work: Work, repo: ForgeRepo) {
  const id = await refOf(work, "repository", repo.externalId, repo.url);

  await upsertRepositories(
    work.db,
    work.installationId,
    [{ id, fullName: repo.fullName, private: repo.private }],
    new Date(),
  );
  await work.db
    .update(schema.githubRepository)
    .set({ connectionId: work.connection.id })
    .where(eq(schema.githubRepository.id, id));

  return id;
}

// Gitea's webhooks leave a job's workflow out, but its relay job named it when it was answered.
async function runWorkflow(db: Db, runId: number) {
  const { workflowJob } = schema;

  const [row] = await db
    .select({ name: workflowJob.workflowName })
    .from(workflowJob)
    .where(and(eq(workflowJob.runId, runId), isNotNull(workflowJob.workflowName)))
    .limit(1);

  return row?.name ?? null;
}

/** The job as the tables and the Router know jobs: GitHub's shape, with local ids. */
async function localJob(work: Work, job: ForgeJob): Promise<JobMessage> {
  const [repositoryId, runId, id] = await Promise.all([
    storeRepo(work, job.repo),
    refOf(work, "run", job.runExternalId, job.runUrl),
    refOf(work, "job", job.externalId, job.url),
  ]);

  // A GitLab pipeline only has a name when its file gives it one.
  const unnamed = work.connection.forge === "gitlab" ? "Pipeline" : null;
  const workflowName = job.workflow ?? (await runWorkflow(work.db, runId)) ?? unnamed;

  return {
    event: "workflow_job",
    deliveryId: `${work.connection.id}:${job.externalId}`,
    action: job.status,
    installationId: work.installationId,
    receivedAt: new Date().toISOString(),
    repository: { id: repositoryId, fullName: job.repo.fullName },
    job: {
      id,
      runId,
      runAttempt: job.runAttempt,
      name: job.name,
      workflowName,
      status: job.status,
      conclusion: job.conclusion,
      labels: job.labels,
      headBranch: job.headBranch,
      headSha: job.headSha,
      runnerName: job.runnerName,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    },
  };
}

async function record(work: Work, message: JobMessage, isPick: boolean) {
  const { db, connection, installationId } = work;
  const installation = await findInstallation(db, installationId);
  const lookup = { installation, workspaceId: connection.workspaceId };

  // `ubuntu-latest` here is the forge's own runner. Counted as self-hosted, it never reads as
  // minutes GitHub bills.
  const timed = {
    ...message,
    job: { ...message.job, labels: [...message.job.labels, "self-hosted"] },
  };

  await Promise.all([
    recordWorkflowJob(db, message, isPick, lookup),
    recordJobTiming(db, timed, lookup),
  ]);
}

async function processJob(work: Work, job: ForgeJob) {
  const message = await localJob(work, job);
  const isPick = job.labels.includes(RELAY_LABEL);

  await record(work, message, isPick);

  if (isPick) {
    if (job.status === "queued") await answer(work, job, message);

    return;
  }

  const routeId = routeIdFromLabels(job.labels);

  if (routeId) {
    const { env, connection } = work;
    const handled = await dispatchRoute(env, message, routeId, connection.workspaceId, true);
    log.info("forge.job", "forge job handled", { connectionId: connection.id, ...handled });
  }
}

/** Answers a queued relay job, then records how it ended: not every forge sends that. */
async function answer(work: Work, job: ForgeJob, message: JobMessage) {
  const { env, db, client, connection } = work;
  const startedAt = new Date().toISOString();
  const decisions: { request: RelayRequest; answer: RelayAnswer }[] = [];

  const outcome = await client.answerRelayJob(job, async (request) => {
    const answered = await decide(work, request);
    decisions.push({ request, answer: answered });

    return answered;
  });

  await noteConnection(db, connection.id, { error: null });

  const made = decisions.at(-1);

  log.info("forge.relay_answered", "relay job answered", {
    connectionId: connection.id,
    outcome,
    routed: made ? "runner" in made.answer : undefined,
  });

  if (outcome !== "answered" || !made) return;

  // The forge may have handed over another run's relay job, one whose webhook was lost, so this one
  // still waits: look again.
  if (made.request.runExternalId !== job.runExternalId)
    await enqueueForgeEvent(env, { connectionId: connection.id, kind: "scan", label: RELAY_LABEL });
  else
    await record(
      work,
      {
        ...message,
        action: "completed",
        job: {
          ...message.job,
          workflowName: made.request.workflow ?? message.job.workflowName,
          status: "completed",
          conclusion: "runner" in made.answer ? "success" : "failure",
          startedAt,
          completedAt: new Date().toISOString(),
        },
      },
      true,
    );

  if ("runner" in made.answer && routeIdFromLabels([made.answer.runner]))
    await enqueueForgeEvent(
      env,
      { connectionId: connection.id, kind: "scan", label: made.answer.runner, looks: LOOKS },
      LOOK_SECONDS[connection.forge],
    );
}

/** Where a claimed relay job's run goes: the workspace's Router walks the runner order. */
async function decide(work: Work, request: RelayRequest): Promise<RelayAnswer> {
  const { env, db, client, connection, installationId } = work;
  const { workspaceId } = connection;
  // Read now, since it says whether the repository is private: a machine never runs a public one's.
  const repo = await client.repo(request.repo);

  if (!repo)
    return { error: `${NO_RUNNER}: ${PRODUCT_NAME} doesn't have access to ${request.repo}.` };

  const [repositoryId, runId] = await Promise.all([
    storeRepo(work, repo),
    refOf(work, "run", request.runExternalId, repo.url),
  ]);

  const { cpus } = relayTarget(new Map(Object.entries(request.inputs)));
  const starter = request.startedBy ? { login: request.startedBy, id: null } : null;

  const context: JobContext = {
    repo: repo.fullName,
    runId,
    runAttempt: request.runAttempt,
    workflow: request.workflow,
    workflowPath: null,
    // The forge's own runners take the place GitHub's hosted ones have in the runner order.
    ...relayInputs({
      machine: parseLabels(request.inputs.machine),
      github: parseLabels(request.inputs.fallback),
    }),
    startedBy: starter,
    triggeredBy: starter,
    ...(cpus !== undefined && { target: { cpus } }),
  };

  const decision = await env.ROUTER.getByName(workspaceId).route({
    workspaceId,
    installationId,
    repositoryId,
    repo: repo.fullName,
    runId,
    ...relayInputs(context),
    private: repo.private,
    startedBy: starter,
    triggeredBy: starter,
    runAttempt: request.runAttempt,
    cpus,
    forge: { id: connection.forge, connectionId: connection.id },
  });

  // The relay step calls the forge's own runners `fallback`.
  const reason =
    decision.runner === null ? decision.reason.replaceAll("`github`", "`fallback`") : null;

  // For the Activity page. Losing it only loses the explanation.
  await recordPick(db, {
    workspaceId,
    repositoryId,
    context,
    jobName: request.jobName || null,
    pickJobId: null,
    decision,
    reason,
  }).catch((error) =>
    log.error("pick.not_recorded", "pick not recorded", { error: errorMessage(error) }),
  );

  return decision.runner === null ? { error: reason ?? NO_RUNNER } : { runner: decision.runner };
}

/**
 * Every 15 minutes: a look at every connected server for relay jobs whose webhook was lost, and for
 * the jobs of runs routed to a machine that haven't started.
 */
export async function scanForges(env: Env, db: Db, now = Date.now()) {
  const [connections, unstarted] = await Promise.all([
    db.select({ id: schema.forgeConnection.id }).from(schema.forgeConnection),
    unstartedRoutes(db, now),
  ]);

  await Promise.all(
    [...connections.map(({ id }) => ({ connectionId: id, label: RELAY_LABEL })), ...unstarted].map(
      (look) => enqueueForgeEvent(env, { ...look, kind: "scan" }),
    ),
  );
}

// The labels of the last day's routes on connected servers that no job is known to have started
// on. Looking a job up again is safe: the Router and MachineLink know one they already have.
async function unstartedRoutes(db: Db, now: number) {
  const { routeDecision, githubRepository, workflowJob } = schema;

  const rows = await db
    .selectDistinct({ connectionId: githubRepository.connectionId, label: routeDecision.runner })
    .from(routeDecision)
    .innerJoin(githubRepository, eq(githubRepository.id, routeDecision.repositoryId))
    .where(
      and(
        lt(routeDecision.repositoryId, 0),
        eq(routeDecision.step, "machine"),
        gt(routeDecision.createdAt, new Date(now - ROUTE_LOOKED_FOR_MS)),
        lt(routeDecision.createdAt, new Date(now - ROUTE_SETTLES_MS)),
        notExists(
          db
            .select({ id: workflowJob.id })
            .from(workflowJob)
            .where(
              and(
                eq(workflowJob.runId, routeDecision.runId),
                ne(workflowJob.status, "queued"),
                sql`instr(${workflowJob.labels}, '"' || ${routeDecision.runner} || '"') > 0`,
              ),
            ),
        ),
      ),
    )
    .limit(MAX_ROUTES);

  return rows.flatMap(({ connectionId, label }) =>
    connectionId && label ? [{ connectionId, label }] : [],
  );
}
