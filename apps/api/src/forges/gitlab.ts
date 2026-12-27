// GitLab, on gitlab.com and self-managed. gitlab.com limits how often a token calls its API, so each
// method says how many requests it makes.
import { z } from "zod";
import { KINHIN_RELAY_LABEL } from "../routing/labels.ts";
import { answered, eachOf, gitlabApi, GitLabError } from "./gitlab-api.ts";
import { ApiJob, forgeJob, forgeRepo, Project, readJobHook } from "./gitlab-jobs.ts";
import { answerRelayJob, deleteRunner, registerRunner } from "./gitlab-relay.ts";
import { signingToken, verifyGitLabWebhook } from "./gitlab-webhooks.ts";
import {
  type Forge,
  type ForgeClient,
  type ForgeJob,
  ForgeProblem,
  type OpenConnection,
  type ServerCheck,
} from "./types.ts";

// The oldest release whose job webhooks are documented to name the pipeline that started a child
// pipeline, which is how Relay knows the job it routed. Runner authentication tokens (16.0) are older.
const MIN_VERSION = [17, 6] as const;

// From 19.1 a webhook can be signed, so its secret isn't in the request.
const SIGNED_WEBHOOKS = [19, 1] as const;

// Maintainer: may add webhooks and register runners.
const MAINTAINER = 40;

// How much of a big group one scan or one webhook setup covers, most recently active first.
const MAX_GROUP_PAGES = 2;
const MAX_JOB_PAGES = 5;

// The webhook id of a group whose projects each have a webhook of their own.
const PROJECT_HOOKS = "projects:";

const Id = z.object({ id: z.number() });

type Id = z.infer<typeof Id>;

const Version = z.object({ version: z.string() });
const Hook = z.object({ id: z.number(), url: z.string() });

const TokenDetails = z.object({
  scopes: z.array(z.string()).default([]),
  granular: z.boolean().optional(),
});

const Parents = z.object({
  data: z.object({
    project: z
      .record(
        z.string(),
        z.object({ upstream: z.object({ id: z.string() }).nullable() }).nullable(),
      )
      .nullable(),
  }),
});

const projectPath = (idOrName: string) => `/v4/projects/${encodeURIComponent(idOrName)}`;

function isAtLeast(version: string, [major, minor]: readonly [number, number]) {
  const [ownMajor = 0, ownMinor = 0] = version.split(".").map((part) => Number.parseInt(part, 10));

  return ownMajor > major || (ownMajor === major && ownMinor >= minor);
}

function gitlabClient(connection: OpenConnection): ForgeClient {
  const { serverUrl, scope } = connection;
  const api = gitlabApi(connection);

  const project = (idOrName: string) => api.read(Project, projectPath(idOrName));

  /** The scope's projects where the token is Maintainer. A repository scope has the one. */
  async function projects() {
    if (scope.kind === "repository") return [await project(scope.name)];

    return api.list(
      Project,
      `/v4/groups/${encodeURIComponent(scope.name)}/projects?include_subgroups=true&with_shared=false&archived=false&min_access_level=${MAINTAINER}&order_by=last_activity_at`,
      MAX_GROUP_PAGES,
    );
  }

  /** Runs `work` on each project. In a group, one that refuses doesn't stop the others. */
  async function eachProject<R>(work: (project: z.infer<typeof Project>) => Promise<R[]>) {
    const found = await eachOf(await projects(), async (one) => {
      try {
        return await work(one);
      } catch (error) {
        if (scope.kind === "repository" || !answered(error, 403, 404)) throw error;

        return [];
      }
    });

    return found.flat();
  }

  /** How many times a pipeline has run the job of this name, this one included. */
  async function attempts(projectId: string, jobs: { id: number; name: string; pipeline: Id }[]) {
    const pipelines = [...new Set(jobs.map((job) => job.pipeline.id))];

    const all = await eachOf(pipelines, (id) =>
      api.list(ApiJob, `${projectPath(projectId)}/pipelines/${id}/jobs?include_retried=true`, 5),
    );

    const found = all.flat();

    return (job: { id: number; name: string; pipeline: Id }) =>
      1 +
      found.filter(
        (other) =>
          other.pipeline.id === job.pipeline.id && other.name === job.name && other.id < job.id,
      ).length;
  }

  /** The pipelines that started these child pipelines, by the child's id. */
  async function parents(repo: string, pipelineIds: number[]) {
    if (pipelineIds.length === 0) return new Map<number, string>();

    const fields = pipelineIds.map(
      (id) => `p${id}: pipeline(id: "gid://gitlab/Ci::Pipeline/${id}") { upstream { id } }`,
    );

    const { data } = await api.read(Parents, "/graphql", {
      method: "POST",
      json: {
        query: `query ($repo: ID!) { project(fullPath: $repo) { ${fields.join(" ")} } }`,
        variables: { repo },
      },
    });

    return new Map(
      pipelineIds.flatMap((id) => {
        const parent = data.project?.[`p${id}`]?.upstream?.id.split("/").at(-1);

        return parent ? [[id, parent] as const] : [];
      }),
    );
  }

  const isRoutedChild = (job: ApiJob) =>
    job.pipeline.source === "parent_pipeline" && !job.tag_list.includes(KINHIN_RELAY_LABEL);

  const readJob = (projectId: string, jobId: string) =>
    api.read(ApiJob, `${projectPath(projectId)}/jobs/${encodeURIComponent(jobId)}`);

  async function isQueued(job: { repo: string; externalId: string }) {
    try {
      return (await readJob(job.repo, job.externalId)).status === "pending";
    } catch (error) {
      if (answered(error, 404)) return false;
      throw error;
    }
  }

  return {
    check: () => checkConnection(connection),

    // Calls: 2, or for a group without group webhooks 3 and 2 or 3 more per project.
    async addWebhook(url, secret) {
      const { version } = await api.read(Version, "/v4/version");

      const hook = {
        url,
        job_events: true,
        push_events: false,
        enable_ssl_verification: true,
        ...(isAtLeast(version, SIGNED_WEBHOOKS)
          ? { signing_token: await signingToken(secret) }
          : { token: secret }),
      };

      if (scope.kind === "repository") {
        const { id } = await asProblem("add a webhook", () =>
          api.read(Id, `${projectPath(scope.name)}/hooks`, { method: "POST", json: hook }),
        );

        return String(id);
      }

      try {
        const { id } = await api.read(Id, `/v4/groups/${encodeURIComponent(scope.name)}/hooks`, {
          method: "POST",
          json: hook,
        });

        return String(id);
      } catch (error) {
        // Group webhooks need GitLab Premium and the Owner role. Without them each project gets its
        // own. A second call replaces them, which also covers projects added since.
        if (!answered(error, 403, 404)) throw error;
      }

      await removeProjectHooks(url);

      const added = await eachProject(async ({ id }) => [
        await api.read(Id, `${projectPath(String(id))}/hooks`, { method: "POST", json: hook }),
      ]);

      if (added.length === 0)
        throw new ForgeProblem(`GitLab let Relay add a webhook to no project in ${scope.name}.`);

      return `${PROJECT_HOOKS}${url}`;
    },

    // Calls: 2 for a project and 1 for a group, or for project webhooks in a group 1 and 2 per
    // project.
    async removeWebhook(id) {
      if (id.startsWith(PROJECT_HOOKS)) return removeProjectHooks(id.slice(PROJECT_HOOKS.length));

      try {
        // By id, since GitLab doesn't redirect a DELETE to a renamed project.
        const owner =
          scope.kind === "repository"
            ? projectPath(String((await project(scope.name)).id))
            : `/v4/groups/${encodeURIComponent(scope.name)}`;

        await api.send("DELETE", `${owner}/hooks/${encodeURIComponent(id)}`);
      } catch (error) {
        if (!answered(error, 404)) throw error;
      }
    },

    // Calls: 1.
    async repo(fullName) {
      try {
        return forgeRepo(serverUrl, await project(fullName));
      } catch (error) {
        if (answered(error, 404)) return null;
        throw error;
      }
    },

    // Calls: 2 for a repository, or 1 and 1 per project for a group. A project with waiting jobs
    // takes 1 more per pipeline, and 1 more when some are in child pipelines.
    async waitingJobs(label) {
      return eachProject(async (one) => {
        const repo = forgeRepo(serverUrl, one);

        const pending = await api.list(
          ApiJob,
          `${projectPath(repo.externalId)}/jobs?scope[]=pending`,
          MAX_JOB_PAGES,
        );

        const jobs = pending.filter((job) => job.tag_list.includes(label));

        if (jobs.length === 0) return [];
        const attempt = await attempts(repo.externalId, jobs);
        const children = jobs.filter(isRoutedChild).map((job) => job.pipeline.id);
        const parentOf = await parents(repo.fullName, [...new Set(children)]);

        return jobs.flatMap((job): ForgeJob[] => {
          const run = isRoutedChild(job) ? parentOf.get(job.pipeline.id) : undefined;

          const waiting = forgeJob(repo, job, {
            runExternalId: run ?? String(job.pipeline.id),
            runAttempt: attempt(job),
            workflow: null,
          });

          return waiting ? [waiting] : [];
        });
      });
    },

    // Calls: 1.
    async completeJob(job) {
      try {
        const found = await readJob(job.repo.externalId, job.externalId);

        return forgeJob(job.repo, found, {
          // The webhook took it for a child pipeline's routed job until its tags said otherwise.
          runExternalId: isRoutedChild(found) ? job.runExternalId : String(found.pipeline.id),
          runAttempt: job.runAttempt,
          workflow: job.workflow,
        });
      } catch (error) {
        if (answered(error, 404)) return null;
        throw error;
      }
    },

    // Calls: 7 when it answers with a runner, 6 with an error.
    answerRelayJob: (job, decide) =>
      answerRelayJob(api, job, {
        decide,
        isQueued: () => isQueued({ repo: job.repo.externalId, externalId: job.externalId }),
        async describe(jobId) {
          const claimed = await readJob(job.repo.externalId, String(jobId));
          const isAsked = String(jobId) === job.externalId;

          return {
            repo: job.repo.fullName,
            runExternalId: String(claimed.pipeline.id),
            runAttempt: isAsked
              ? job.runAttempt
              : (await attempts(job.repo.externalId, [claimed]))(claimed),
            workflow: isAsked ? job.workflow : null,
            jobName: claimed.name,
            startedBy: claimed.user?.username ?? null,
          };
        },
      }),

    // Calls: 2.
    async createRunner(repo, { name, label }) {
      const { id } = await project(repo);

      const runner = await asProblem("register a runner", () =>
        registerRunner(api, String(id), { name, tag: label }),
      );

      return {
        forge: "gitlab",
        server: serverUrl,
        id: String(runner.id),
        uuid: null,
        token: runner.token,
        name,
        label,
      };
    },

    // Calls: 1.
    removeRunner: (_repo, { id }) => deleteRunner(api, id),

    // Calls: 1.
    isQueued,
  };

  async function removeProjectHooks(url: string) {
    await eachProject(async ({ id }) => {
      const hooks = await api.list(Hook, `${projectPath(String(id))}/hooks`, 1);

      for (const hook of hooks.filter((one) => one.url === url))
        await api.send("DELETE", `${projectPath(String(id))}/hooks/${hook.id}`);

      return [];
    });
  }
}

/** Turns a refusal the person who connected can fix into words for them. */
async function asProblem<T>(action: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (answered(error, 403))
      throw new ForgeProblem(
        `GitLab didn't let Relay ${action}. The access token needs the api scope and the Maintainer role.`,
      );

    if (answered(error, 400, 422) && error instanceof GitLabError)
      throw new ForgeProblem(`GitLab didn't let Relay ${action}. ${error.message}`);
    throw error;
  }
}

// Calls: 4 for a repository, 5 for a group.
async function checkConnection(connection: OpenConnection): Promise<ServerCheck> {
  const { scope, serverUrl } = connection;
  const api = gitlabApi(connection);

  if (scope.kind === "server")
    throw new ForgeProblem(
      "Relay can't connect a whole GitLab server. Connect a group or a project.",
    );

  let version: string;

  try {
    ({ version } = await api.read(Version, "/v4/version"));
  } catch (error) {
    if (error instanceof ForgeProblem) throw error;

    // A token without the api or read_api scope.
    if (answered(error, 403)) throw missingScope();
    throw new ForgeProblem(`No GitLab server answered at ${serverUrl}. Check the address.`);
  }

  if (!isAtLeast(version, MIN_VERSION))
    throw new ForgeProblem(
      `This server runs GitLab ${version}. Relay needs GitLab ${MIN_VERSION.join(".")} or later.`,
    );

  const token = await api.read(TokenDetails, "/v4/personal_access_tokens/self");

  // A fine-grained token lists permissions instead of scopes. The calls below find what it lacks.
  if (!token.granular && !token.scopes.includes("api")) throw missingScope();

  return {
    version,
    scope: await (scope.kind === "repository" ? checkProject() : checkGroup()),
  };

  async function checkProject() {
    const project = await visible("project", () =>
      api.read(Project, projectPath(connection.scope.name)),
    );

    const name = project.path_with_namespace;

    if (project.builds_access_level === "disabled")
      throw new ForgeProblem(
        `CI/CD is turned off for ${name}. Turn it on in the project's settings, under General > Visibility, project features, permissions.`,
      );

    try {
      // Only a Maintainer may list webhooks.
      await api.read(z.array(Id), `${projectPath(String(project.id))}/hooks?per_page=1`);
    } catch (error) {
      if (!answered(error, 403)) throw error;
      throw new ForgeProblem(`The access token needs the Maintainer role on ${name}.`);
    }

    return { kind: "repository" as const, name };
  }

  async function checkGroup() {
    const path = `/v4/groups/${encodeURIComponent(connection.scope.name)}`;

    const group = await visible("group", () =>
      api.read(z.object({ full_path: z.string() }), `${path}?with_projects=false`),
    );

    const projects = await api.read(
      z.array(Id),
      `${path}/projects?include_subgroups=true&with_shared=false&archived=false&min_access_level=${MAINTAINER}&per_page=1`,
    );

    if (projects.length === 0)
      throw new ForgeProblem(
        `The access token has the Maintainer role on no project in ${group.full_path}. Give it that role on the group, or add a project to the group first.`,
      );

    return { kind: "organization" as const, name: group.full_path };
  }

  async function visible<T>(kind: "project" | "group", work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (!answered(error, 403, 404)) throw error;
      throw new ForgeProblem(
        `The access token can't see a ${kind} at ${connection.scope.name}. Check its full path and the token's access.`,
      );
    }
  }
}

const missingScope = () =>
  new ForgeProblem("The access token is missing the api scope. Create one that has it.");

export const gitlab: Forge = {
  id: "gitlab",
  name: "GitLab",
  client: gitlabClient,
  verifyWebhook: verifyGitLabWebhook,
  readWebhook: (headers, body, { serverUrl }) =>
    headers.get("x-gitlab-event") === "Job Hook" ? readJobHook(body, serverUrl) : null,
};
