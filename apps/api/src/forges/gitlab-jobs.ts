// GitLab's jobs in Relay's words, from a job webhook and from the REST API.
//
// The job a relay job routes runs in a child pipeline, so its run is the pipeline that started the
// child: the relay job's own. A relay job's run is always the pipeline it's in, even when that's a
// child pipeline itself.
import { z } from "zod";
import { usesKinhinRelay } from "../routing/labels.ts";
import type { ForgeEvent, ForgeJob, ForgeRepo } from "./types.ts";

// GitLab's project visibility levels are 0 (private), 10 (anyone signed in) and 20 (public).
const PRIVATE = 0;

export const Project = z.object({
  id: z.number(),
  path_with_namespace: z.string().min(1),
  visibility: z.string().optional(),
  builds_access_level: z.string().optional(),
});

/** A job as GET /projects/:id/jobs and /projects/:id/jobs/:id answer it. */
export const ApiJob = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  ref: z.string().nullish(),
  tag: z.boolean().nullish(),
  tag_list: z.array(z.string()).default([]),
  created_at: z.string(),
  started_at: z.string().nullish(),
  finished_at: z.string().nullish(),
  failure_reason: z.string().nullish(),
  user: z.object({ username: z.string() }).nullish(),
  runner: z.object({ description: z.string().nullish() }).nullish(),
  pipeline: z.object({ id: z.number(), sha: z.string(), source: z.string().nullish() }),
});

export type ApiJob = z.infer<typeof ApiJob>;

const JobHook = z.object({
  object_kind: z.literal("build"),
  ref: z.string().nullish(),
  tag: z.boolean().nullish(),
  sha: z.string(),
  retries_count: z.number().default(0),
  build_id: z.number(),
  build_name: z.string(),
  build_status: z.string(),
  build_created_at: z.string(),
  build_started_at: z.string().nullish(),
  build_finished_at: z.string().nullish(),
  build_failure_reason: z.string().nullish(),
  pipeline_id: z.number(),
  runner: z
    .object({ description: z.string().nullish(), tags: z.array(z.string()).nullish() })
    .nullish(),
  commit: z.object({ name: z.string().nullish() }).nullish(),
  project: z.object({
    id: z.number(),
    path_with_namespace: z.string().min(1),
    visibility_level: z.number(),
  }),
  source_pipeline: z
    .object({ project: z.object({ id: z.number() }), pipeline_id: z.number() })
    .nullish(),
});

/** A GitLab project as a Relay repository. One any signed-in user can see isn't private. */
export const forgeRepo = (serverUrl: string, project: z.infer<typeof Project>): ForgeRepo => ({
  externalId: String(project.id),
  fullName: project.path_with_namespace,
  private: project.visibility === "private",
  url: `${serverUrl}/${project.path_with_namespace}`,
});

const STATUSES = new Map<string, ForgeJob["status"]>([
  ["pending", "queued"],
  ["running", "in_progress"],
  ["canceling", "in_progress"],
  ["success", "completed"],
  ["failed", "completed"],
  ["canceled", "completed"],
  ["skipped", "completed"],
]);

/**
 * GitLab's status in Relay's words, or null for a job that isn't waiting for a runner yet: created,
 * scheduled, preparing, waiting for a resource, or waiting for someone to press play.
 */
export const jobStatus = (status: string) => STATUSES.get(status) ?? null;

const CONCLUSIONS = new Map([
  ["success", "success"],
  ["failed", "failure"],
  ["canceled", "cancelled"],
  ["skipped", "skipped"],
]);

const TIMEOUTS = new Set([
  "job_execution_timeout",
  "job_execution_server_timeout",
  "server_timeout_running",
]);

function conclusion(status: string, failure: string | null | undefined) {
  if (status === "failed" && failure && TIMEOUTS.has(failure)) return "timed_out";

  return CONCLUSIONS.get(status) ?? null;
}

const isoTime = (time: string) => new Date(time).toISOString();
const optionalTime = (time: string | null | undefined) => (time ? isoTime(time) : null);

/** The branch, or null for a Git tag's pipeline or a merge request's (refs/merge-requests/…). */
const branch = (job: { ref?: string | null | undefined; tag?: boolean | null | undefined }) =>
  !job.ref || job.tag || job.ref.startsWith("refs/") ? null : job.ref;

const links = (repo: ForgeRepo, jobId: number, runExternalId: string) => ({
  url: `${repo.url}/-/jobs/${jobId}`,
  runUrl: `${repo.url}/-/pipelines/${runExternalId}`,
});

/** A job webhook as an event, or null for one Relay ignores. */
export function readJobHook(body: string, serverUrl: string): ForgeEvent | null {
  let payload: unknown;

  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }

  const parsed = JobHook.safeParse(payload);

  if (!parsed.success) return null;
  const hook = parsed.data;
  const status = jobStatus(hook.build_status);

  if (!status) return null;

  const repo = forgeRepo(serverUrl, {
    ...hook.project,
    visibility: hook.project.visibility_level === PRIVATE ? "private" : "shared",
  });

  // The payload doesn't say which tags the job asks for, only which tags its runner has. A runner
  // Relay registers has the one tag its job asked for, so that's as good once the job has one.
  const labels = hook.runner?.tags ?? [];
  const source = hook.source_pipeline;
  const isChild = source?.project.id === hook.project.id && !usesKinhinRelay(labels);
  const runExternalId = String(isChild ? source.pipeline_id : hook.pipeline_id);

  const job: ForgeJob = {
    externalId: String(hook.build_id),
    runExternalId,
    runAttempt: hook.retries_count + 1,
    repo,
    name: hook.build_name,
    workflow: hook.commit?.name ?? null,
    status,
    conclusion: conclusion(hook.build_status, hook.build_failure_reason),
    labels,
    runnerName: hook.runner?.description ?? null,
    headBranch: branch(hook),
    headSha: hook.sha,
    createdAt: isoTime(hook.build_created_at),
    startedAt: optionalTime(hook.build_started_at),
    completedAt: optionalTime(hook.build_finished_at),
    ...links(repo, hook.build_id, runExternalId),
  };

  return labels.length > 0 ? { kind: "job", job } : { kind: "scan", job };
}

/** A job from the API, or null when it isn't waiting for a runner yet. */
export function forgeJob(
  repo: ForgeRepo,
  job: ApiJob,
  run: { runExternalId: string; runAttempt: number; workflow: string | null },
): ForgeJob | null {
  const status = jobStatus(job.status);

  if (!status) return null;

  return {
    externalId: String(job.id),
    ...run,
    repo,
    name: job.name,
    status,
    conclusion: conclusion(job.status, job.failure_reason),
    labels: job.tag_list,
    runnerName: job.runner?.description ?? null,
    headBranch: branch(job),
    headSha: job.pipeline.sha,
    createdAt: isoTime(job.created_at),
    startedAt: optionalTime(job.started_at),
    completedAt: optionalTime(job.finished_at),
    ...links(repo, job.id, run.runExternalId),
  };
}
