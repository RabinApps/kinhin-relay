import { z } from "zod";
import {
  type GiteaApi,
  GiteaClient,
  type GiteaVariant,
  repoPath,
  scopePath,
} from "./gitea-client.ts";
import { Job, readJobEvent, toForgeJob, verifySignature } from "./gitea-webhook.ts";
import type { Forge, ForgeJob, ForgeRepo } from "./types.ts";

// 50 is the most a server gives by default.
const PAGE = 50;
const MAX_PAGES = 20;

const JobList = z.object({
  jobs: z.array(Job.extend({ run_url: z.string() })).nullish(),
  total_count: z.number(),
});

const Status = z.object({ status: z.string() });

const variant: GiteaVariant = {
  id: "gitea",
  name: "Gitea",
  minimum: {
    major: 28,
    why: "the first version where a job's runs-on can use another job's output",
  },
  events: ["workflow_job"],
  waitingJobs,
  isQueued,
};

async function waitingJobs(api: GiteaApi, label: string) {
  const found: ForgeJob[] = [];
  const repos = new Map<string, ForgeRepo | null>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await api.request(
      `${scopePath(api.scope)}/actions/jobs?status=queued&limit=${PAGE}&page=${page}`,
      JobList,
    );

    for (const entry of data?.jobs ?? []) {
      if (!entry.labels?.some((one) => one.toLowerCase() === label.toLowerCase())) continue;
      // The list doesn't say whose job it is, except in its links.
      const name = /\/api\/v1\/repos\/([^/]+\/[^/]+)\/actions\//.exec(entry.run_url)?.[1];

      if (!name) continue;

      if (!repos.has(name)) repos.set(name, await api.repo(name));
      const repo = repos.get(name);
      const job = repo && toForgeJob(entry, repo, api);

      if (job) found.push(job);
    }

    if (!data?.jobs?.length || page * PAGE >= data.total_count) break;
  }

  return found;
}

async function isQueued(api: GiteaApi, job: { repo: string; externalId: string }) {
  const { data } = await api.request(
    `${repoPath(job.repo)}/actions/jobs/${encodeURIComponent(job.externalId)}`,
    Status,
    { allow: [404] },
  );

  return data?.status === "queued";
}

export const gitea: Forge = {
  id: "gitea",
  name: "Gitea",
  client: (connection) => new GiteaClient(connection, variant),
  verifyWebhook: verifySignature,
  readWebhook: (headers, body, { serverUrl }) => readJobEvent(headers, body, serverUrl),
};
