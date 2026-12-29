import { z } from "zod";
import { type GiteaApi, GiteaClient, type GiteaVariant, scopePath } from "./gitea-client.ts";
import { readJobEvent, verifySignature } from "./gitea-webhook.ts";
import type { Forge, ForgeJob, ForgeRepo, ForgeScope } from "./types.ts";

const Waiting = z.object({
  id: z.number(),
  name: z.string(),
  runs_on: z.array(z.string()),
  status: z.string().optional(),
  repo_id: z.number().optional(),
  // Not in the versions this was written against. Read in case a newer one sends them.
  run_id: z.number().optional(),
  attempt: z.number().optional(),
});

type Waiting = z.infer<typeof Waiting>;

const WaitingList = z.array(Waiting).nullable();

const variant: GiteaVariant = {
  id: "forgejo",
  name: "Forgejo",
  minimum: { major: 15, why: "the first version with runners that take a single job" },
  // Forgejo sends job webhooks from version 17. Before that, Relay looks for waiting jobs after
  // the events that usually start them. A server ignores an event it doesn't know.
  events: [
    "workflow_job",
    "push",
    "create",
    "delete",
    "release",
    "pull_request",
    "issues",
    "issue_comment",
  ],
  waitingJobs,
  isQueued,
};

async function waitingJobs(api: GiteaApi, label: string) {
  const found: ForgeJob[] = [];
  const repos = new Map<number, ForgeRepo | null>();
  const own = api.scope.kind === "repository" ? await api.repo(api.scope.name) : null;

  for (const job of await listWaiting(api, api.scope, label)) {
    let repo = own;

    if (!repo && job.repo_id) {
      if (!repos.has(job.repo_id)) repos.set(job.repo_id, await api.repoById(job.repo_id));
      repo = repos.get(job.repo_id) ?? null;
    }

    if (repo) found.push(toJob(job, repo));
  }

  return found;
}

async function isQueued(api: GiteaApi, job: { repo: string; externalId: string; label: string }) {
  const waiting = await listWaiting(api, { kind: "repository", name: job.repo }, job.label);

  return waiting.some(({ id }) => String(id) === job.externalId);
}

// The jobs a runner with only this label could take. The server answers null for none.
async function listWaiting(api: GiteaApi, scope: ForgeScope, label: string) {
  const query = `runners/jobs?labels=${encodeURIComponent(label)}`;
  const path = `${scopePath(scope)}/actions/${query}`;

  const reply = await api.request(path, WaitingList, {
    allow: scope.kind === "server" ? [404] : [],
  });

  // The server-wide list was at /admin/runners before it moved next to the others.
  const { data } = reply.status === 404 ? await api.request(`/admin/${query}`, WaitingList) : reply;

  return data?.filter(({ status = "waiting" }) => status === "waiting") ?? [];
}

// The list says little about a job: no commit, no times and, as far as we know, no run. The
// claimed relay job names its run itself.
function toJob(job: Waiting, repo: ForgeRepo): ForgeJob {
  const actions = `${repo.url}/actions`;

  return {
    externalId: String(job.id),
    runExternalId: job.run_id ? String(job.run_id) : `job-${job.id}`,
    runAttempt: Math.max(1, job.attempt ?? 1),
    repo,
    name: job.name,
    workflow: null,
    status: "queued",
    conclusion: null,
    labels: job.runs_on,
    runnerName: null,
    headBranch: null,
    headSha: "",
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    url: actions,
    runUrl: actions,
  };
}

export const forgejo: Forge = {
  id: "forgejo",
  name: "Forgejo",
  client: (connection) => new GiteaClient(connection, variant),
  verifyWebhook: verifySignature,
  // Anything but a job Relay can read is a reason to look for waiting ones.
  readWebhook: (headers, body, { serverUrl }) =>
    readJobEvent(headers, body, serverUrl) ?? { kind: "scan" },
};
