// Where a repository, run or job opens. Ones on a connected Gitea, Forgejo or GitLab server have
// negative ids, made by Relay: the API sends those links on to the server's own page.

const page = (id: number, onGitHub: string) =>
  id < 0 ? `/api/forges/open/${-id}` : `https://github.com/${onGitHub}`;

export const repositoryUrl = (repository: string, repositoryId: number) =>
  page(repositoryId, repository);

export const runUrl = (repository: string, runId: number, attempt?: number | null) =>
  page(runId, `${repository}/actions/runs/${runId}${attempt ? `/attempts/${attempt}` : ""}`);

export const jobUrl = (repository: string, runId: number, jobId: number) =>
  page(jobId, `${repository}/actions/runs/${runId}/job/${jobId}`);
