// What Gitea and Forgejo send, and the jobs their API lists, in Relay's words.
import { verifyGitHubSignature } from "@kinhin-relay/github-webhooks";
import { z } from "zod";
import { parseWith } from "./gitea-http.ts";
import type { ForgeEvent, ForgeJob, ForgeRepo } from "./types.ts";

export const Repo = z.object({
  id: z.number(),
  full_name: z.string().min(1),
  private: z.boolean().optional(),
  html_url: z.string().optional(),
  has_actions: z.boolean().optional(),
});

export const Job = z.object({
  id: z.number(),
  run_id: z.number(),
  run_attempt: z.number().nullish(),
  name: z.string(),
  labels: z.array(z.string()).nullish(),
  status: z.string(),
  conclusion: z.string().nullish(),
  runner_name: z.string().nullish(),
  head_branch: z.string().nullish(),
  head_sha: z.string().nullish(),
  html_url: z.string().nullish(),
  created_at: z.string().nullish(),
  started_at: z.string().nullish(),
  completed_at: z.string().nullish(),
});

const JobEvent = z.object({ workflow_job: Job, repository: Repo });

/** Whether the X-Gitea-Signature header is the body's HMAC-SHA256 with this secret. */
export function verifySignature(headers: Headers, body: string, secret: string) {
  // The same digest as GitHub's header, without its prefix. Forgejo sends this header too.
  return verifyGitHubSignature(secret, body, `sha256=${headers.get("x-gitea-signature") ?? ""}`);
}

const eventOf = (headers: Headers) =>
  headers.get("x-gitea-event-type") || headers.get("x-gitea-event") || "";

/** The job in a `workflow_job` delivery, or null for another event or a job that isn't queued yet. */
export function readJobEvent(headers: Headers, body: string, serverUrl: string): ForgeEvent | null {
  if (eventOf(headers) !== "workflow_job") return null;
  const event = parseWith(JobEvent, body);

  if (!event) return null;

  const job = toForgeJob(event.data.workflow_job, toForgeRepo(event.data.repository, serverUrl), {
    serverUrl,
  });

  return job && { kind: "job", job };
}

export function toForgeRepo(repo: z.infer<typeof Repo>, serverUrl: string): ForgeRepo {
  return {
    externalId: String(repo.id),
    fullName: repo.full_name,
    private: repo.private === true,
    url: onServer(repo.html_url, serverUrl) ?? `${serverUrl}/${repo.full_name}`,
  };
}

/** Null for a job that waits for another job or for approval. */
export function toForgeJob(
  job: z.infer<typeof Job>,
  repo: ForgeRepo,
  { serverUrl }: { serverUrl: string },
): ForgeJob | null {
  const status = STATUSES.get(job.status);

  if (!status) return null;
  const runUrl = `${repo.url}/actions/runs/${job.run_id}`;

  return {
    // Run and job ids are unique across the server.
    externalId: String(job.id),
    runExternalId: String(job.run_id),
    runAttempt: Math.max(1, job.run_attempt ?? 1),
    repo,
    name: job.name,
    workflow: null,
    status,
    conclusion: status === "completed" ? job.conclusion || null : null,
    labels: job.labels ?? [],
    runnerName: job.runner_name || null,
    headBranch: job.head_branch || null,
    headSha: job.head_sha ?? "",
    createdAt: time(job.created_at) ?? new Date().toISOString(),
    startedAt: time(job.started_at),
    completedAt: time(job.completed_at),
    url: onServer(job.html_url, serverUrl) ?? runUrl,
    runUrl,
  };
}

const STATUSES = new Map<string, ForgeJob["status"]>([
  ["queued", "queued"],
  ["in_progress", "in_progress"],
  ["completed", "completed"],
]);

// A time that hasn't come yet is the start of 1970, or of year 1 on Forgejo.
function time(value: string | null | undefined) {
  const at = Date.parse(value ?? "");

  return at > 0 ? new Date(at).toISOString() : null;
}

// Links are shown in the dashboard, so one that leaves the server is dropped.
const onServer = (url: string | null | undefined, serverUrl: string) =>
  url?.startsWith(`${serverUrl}/`) ? url : null;
