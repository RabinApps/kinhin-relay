import { PRODUCT_NAME } from "@kinhin-relay/brand";
// The client Gitea and Forgejo share. Forgejo began as a copy of Gitea and still has the same
// repositories, webhooks, runner registration and runner protocol. They differ in how waiting jobs
// are listed, which each one passes in as its GiteaVariant.
import type { ForgeId, ForgeRunner } from "@kinhin-relay/machine-protocol";
import { z } from "zod";
import { Repo, toForgeRepo } from "./gitea-webhook.ts";
import { call, type CallOptions, type Reply } from "./gitea-http.ts";
import { readRelayTask, type RelayTask } from "./relay-task.ts";
import {
  registerRunner,
  RunnerGone,
  RunnerSession,
  type StepEnd,
  type Task,
  type TaskResult,
} from "./runner-rpc.ts";
import {
  type ForgeClient,
  type ForgeJob,
  ForgeProblem,
  type ForgeRepo,
  type ForgeScope,
  type OpenConnection,
  type RelayAnswer,
  type RelayRequest,
  type ServerCheck,
} from "./types.ts";

/** Calls the server's REST API with the connection's token. `path` follows /api/v1. */
export interface GiteaApi {
  readonly serverUrl: string;
  readonly scope: ForgeScope;
  /** Throws for every failure except the statuses in `allow`. */
  request<T>(
    path: string,
    answer: z.ZodType<T>,
    options?: CallOptions & { allow?: number[] },
  ): Promise<Reply<T>>;
  repo(fullName: string): Promise<ForgeRepo | null>;
  repoById(id: number): Promise<ForgeRepo | null>;
}

export interface GiteaVariant {
  id: ForgeId;
  name: string;
  /** The first major version Relay works with, and what it added. */
  minimum: { major: number; why: string };
  /** The events the webhook asks for. */
  events: string[];
  waitingJobs(api: GiteaApi, label: string): Promise<ForgeJob[]>;
  isQueued(
    api: GiteaApi,
    job: { repo: string; externalId: string; label: string },
  ): Promise<boolean>;
}

const CLAIM_WINDOW_MS = 10_000;
const CLAIM_PAUSE_MS = 1_000;
const FINISH_TRIES = 3;

const Ignored = z.unknown();
const Version = z.object({ version: z.string() }).nullable().catch(null);
const RegistrationToken = z.object({ token: z.string().min(1) });
const Hook = z.object({ id: z.number() });
const Organization = z.object({ name: z.string().nullish(), username: z.string().nullish() });

export class GiteaClient implements ForgeClient, GiteaApi {
  readonly serverUrl: string;
  readonly scope: ForgeScope;
  readonly #token: string;
  readonly #variant: GiteaVariant;

  constructor(connection: OpenConnection, variant: GiteaVariant) {
    this.serverUrl = connection.serverUrl;
    this.scope = connection.scope;
    this.#token = connection.token;
    this.#variant = variant;
  }

  async check(): Promise<ServerCheck> {
    const version = await this.#checkVersion();
    const scope = await this.#findScope();

    // A webhook without an address is refused as invalid, but only after the server has checked
    // that the token may add one. So this proves the right to without adding anything.
    await this.request(`${scopePath(scope)}/hooks`, Ignored, {
      method: "POST",
      json: { type: "gitea", config: {} },
      allow: [422],
    });

    if (scope.kind === "repository") await this.#registrationToken(scope.name);
    // Runners are registered on single repositories. The server checks the token's permissions
    // before it looks for the repository, so one that doesn't exist answers 404 to a good token.
    else
      await this.request("/repos/kinhin-relay-check/kinhin-relay-check/hooks", Ignored, {
        method: "POST",
        json: { type: "gitea", config: {} },
        allow: [404, 422],
      });

    return { version, scope };
  }

  async addWebhook(url: string, secret: string) {
    const { data } = await this.request(`${scopePath(this.scope)}/hooks`, Hook, {
      method: "POST",
      json: {
        type: "gitea",
        active: true,
        events: this.#variant.events,
        config: {
          url,
          secret,
          content_type: "json",
          // Without it, a server-wide webhook is only a template for new repositories.
          is_system_webhook: String(this.scope.kind === "server"),
        },
      },
    });

    if (!data) throw new Error("The server added no webhook");

    return String(data.id);
  }

  async removeWebhook(id: string) {
    await this.request(`${scopePath(this.scope)}/hooks/${wholeNumber(id)}`, Ignored, {
      method: "DELETE",
      allow: [404],
    });
  }

  async repo(fullName: string) {
    return this.#readRepo(repoPath(fullName));
  }

  async repoById(id: number) {
    return this.#readRepo(`/repositories/${id}`);
  }

  waitingJobs(label: string) {
    return this.#variant.waitingJobs(this, label);
  }

  isQueued(job: { repo: string; externalId: string; label: string }) {
    return this.#variant.isQueued(this, job);
  }

  async answerRelayJob(
    job: ForgeJob,
    decide: (request: RelayRequest) => Promise<RelayAnswer>,
  ): Promise<"answered" | "none"> {
    const [label, ...others] = job.labels;

    // A runner takes any job whose labels it has. With more than the relay's own label, it could
    // take a job that was meant for another runner.
    if (!label || others.length > 0) return "none";
    const repo = job.repo.fullName;

    const runner = await this.#register(repo, {
      name: `kinhin-relay-${crypto.randomUUID().slice(0, 8)}`,
      label,
    });

    const session = new RunnerSession(this.serverUrl, runner);
    let task: Task | null = null;

    try {
      task = await this.#claim(session, { repo, externalId: job.externalId, label });
    } finally {
      // The server removes a runner itself once its job ends.
      if (!task) await this.removeRunner(repo, runner);
    }

    if (!task) return "none";
    await answerTask(session, task, decide);

    return "answered";
  }

  async createRunner(repo: string, { name, label }: { name: string; label: string }) {
    const { id, uuid, token } = await this.#register(repo, { name, label });

    return {
      forge: this.#variant.id,
      server: this.serverUrl,
      id,
      uuid,
      token,
      name,
      label,
    } satisfies ForgeRunner;
  }

  async removeRunner(repo: string, { id }: { id: string }) {
    await this.request(`${repoPath(repo)}/actions/runners/${wholeNumber(id)}`, Ignored, {
      method: "DELETE",
      allow: [404],
    });
  }

  async request<T>(
    path: string,
    answer: z.ZodType<T>,
    { allow = [], ...options }: CallOptions & { allow?: number[] } = {},
  ) {
    const reply = await call(this.serverUrl, `/api/v1${path}`, answer, {
      ...options,
      headers: { authorization: `token ${this.#token}` },
    });

    if (reply.status < 300 || allow.includes(reply.status)) return reply;

    if (reply.status === 401)
      throw new ForgeProblem(
        `${this.#variant.name} didn't accept the access token. It may have been deleted. Create a new one and connect again.`,
      );

    if (reply.status === 403) throw new ForgeProblem(this.#refusal(reply.message));
    throw new Error(
      `${this.#variant.name} answered ${reply.status} to ${options.method ?? "GET"} ${path.split("?")[0]}`,
    );
  }

  async #checkVersion() {
    const { name, minimum, id } = this.#variant;
    const { data } = await this.request("/version", Version, { allow: [404] });
    const version = data?.version;

    if (!version)
      throw new ForgeProblem(
        `There's no ${name} server at ${this.serverUrl}. Check the address, including any path after the host.`,
      );
    // Forgejo adds the Gitea version it's compatible with, such as 15.0.0+gitea-1.22.0.
    const isForgejo = version.includes("+gitea-");

    if (isForgejo !== (id === "forgejo"))
      throw new ForgeProblem(
        `This server runs ${isForgejo ? "Forgejo" : "Gitea"}. Connect it as ${isForgejo ? "Forgejo" : "Gitea"} instead.`,
      );
    const major = /^v?(\d+)\./.exec(version)?.[1];

    // A build from the main branch may not have a number. It's newer than any release.
    if (major && Number(major) < minimum.major)
      throw new ForgeProblem(
        `This server runs ${name} ${version.split("+")[0]}. Relay needs ${name} ${minimum.major}.0 or newer, ${minimum.why}.`,
      );

    return version;
  }

  async #findScope(): Promise<ForgeScope> {
    const { kind, name } = this.scope;

    if (kind === "server") return { kind, name: "" };

    if (kind === "organization") {
      const { data } = await this.request(`/orgs/${segment(name)}`, Organization, {
        allow: [404],
      });

      const spelled = data?.name || data?.username;

      if (!spelled)
        throw new ForgeProblem(
          `There's no organization named "${name}" that this token can see. To connect a personal account, connect its repositories one at a time.`,
        );

      return { kind, name: spelled };
    }

    const { data: found } = await this.request(repoPath(name), Repo, { allow: [404] });

    if (!found)
      throw new ForgeProblem(
        `There's no repository named "${name}" that this token can see. Write it as owner/name, and check that the token includes private repositories.`,
      );

    if (found.has_actions === false)
      throw new ForgeProblem(
        `Actions is turned off for ${found.full_name}. Turn it on in the repository's settings.`,
      );

    return { kind, name: found.full_name };
  }

  // The server names the scope a token lacks, as in "required=[write:repository]". Any other
  // refusal is about the person the token belongs to.
  #refusal(message: string) {
    const missing = /required=\[\w+:(\w+)/.exec(message);

    if (missing)
      return `The access token is missing the "${missing[1]}" permission. Create a new token with ${this.#permissions()} set to "Read and Write", then connect again.`;

    if (/webhook/i.test(message) && /disabled/i.test(message))
      return `Webhooks are turned off on this ${this.#variant.name} server. Ask its administrator to turn them on.`;

    return {
      repository:
        "The access token's user must own this repository, or be an administrator of the server, to manage its runners and webhooks.",
      organization:
        "The access token's user must be an owner of this organization to manage its runners and webhooks.",
      server: "The access token's user must be an administrator of the server.",
    }[this.scope.kind];
  }

  // Webhooks belong to the scope, and runners always to a repository in it.
  #permissions() {
    return {
      repository: '"repository"',
      organization: '"organization" and "repository"',
      server: '"admin" and "repository"',
    }[this.scope.kind];
  }

  async #readRepo(path: string) {
    const { data } = await this.request(path, Repo, { allow: [404] });

    return data && toForgeRepo(data, this.serverUrl);
  }

  async #register(repo: string, { name, label }: { name: string; label: string }) {
    return registerRunner(this.serverUrl, await this.#registrationToken(repo), {
      name,
      labels: [label],
    });
  }

  // Lets a runner join this one repository. Gitea only answers POST and Forgejo has only GET.
  async #registrationToken(repo: string) {
    const path = `${repoPath(repo)}/actions/runners/registration-token`;

    const posted = await this.request(path, RegistrationToken, {
      method: "POST",
      allow: [404, 405],
    });

    const data = posted.data ?? (await this.request(path, RegistrationToken)).data;

    if (!data) throw new Error("The server gave no registration token");

    return data.token;
  }

  // The job may have gone to another delivery's runner, so this stops once it isn't queued. One
  // that is still queued can take another ask: the server skips a claim when many runners ask.
  async #claim(session: RunnerSession, job: { repo: string; externalId: string; label: string }) {
    const until = Date.now() + CLAIM_WINDOW_MS;

    for (;;) {
      const task = await session.fetchTask();

      if (task || Date.now() >= until || !(await this.isQueued(job))) return task;
      await sleep(CLAIM_PAUSE_MS);
    }
  }
}

async function answerTask(
  session: RunnerSession,
  task: Task,
  decide: (request: RelayRequest) => Promise<RelayAnswer>,
) {
  const startedAt = new Date().toISOString();
  const relay = readRelayTask(task);

  if ("error" in relay.ask) return finish(session, task, relay, startedAt, relay.ask);
  let answer: RelayAnswer;

  try {
    answer = await decide(relay.ask.request);
  } catch (error) {
    // The job is claimed and can't go back in the queue, so end it before reporting the failure.
    await finish(session, task, relay, startedAt, {
      error: "Relay couldn't pick a runner because of a problem on its side. Run the job again.",
    });
    throw error;
  }

  await finish(session, task, relay, startedAt, answer);
}

async function finish(
  session: RunnerSession,
  task: Task,
  relay: RelayTask,
  startedAt: string,
  answer: RelayAnswer,
) {
  const failed = "error" in answer;

  const lines = failed
    ? answer.error.split(/\r?\n/).map((line) => `::error::${line}`)
    : [`${PRODUCT_NAME} picked the runner ${answer.runner}`];

  const result: TaskResult = failed ? "RESULT_FAILURE" : "RESULT_SUCCESS";
  const skipped: StepEnd = { result: "RESULT_SKIPPED", logLines: 0 };

  const end = {
    result,
    startedAt,
    steps: Array.from({ length: relay.steps }, (_, index) =>
      index === relay.relayStep ? { result, logLines: lines.length } : skipped,
    ),
    outputs: failed
      ? {}
      : Object.fromEntries(relay.outputNames.map((name) => [name, answer.runner])),
  };

  // The log goes first: the runner is gone once its job ends. A job without its log line is still
  // better than one that never ends.
  await session.writeLog(task.id, lines).catch(() => {});

  for (let tries = 1; ; tries++) {
    try {
      return await session.finish(task.id, end);
    } catch (error) {
      // Someone cancelled the job, or an earlier try got through.
      if (error instanceof RunnerGone) return;

      if (tries === FINISH_TRIES) throw error;
      await sleep(CLAIM_PAUSE_MS);
    }
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The API path of a connection's scope. */
export function scopePath({ kind, name }: ForgeScope) {
  if (kind === "server") return "/admin";

  return kind === "organization" ? `/orgs/${segment(name)}` : repoPath(name);
}

export function repoPath(fullName: string) {
  const [owner = "", name = "", ...rest] = fullName.split("/");

  if (rest.length > 0) throw new ForgeProblem("Write the repository as owner/name.");

  return `/repos/${segment(owner)}/${segment(name)}`;
}

// Neither forge allows other characters in a name, and "." or ".." would change the path.
function segment(name: string) {
  if (!/^[\w.-]+$/.test(name) || /^\.+$/.test(name))
    throw new ForgeProblem(`"${name}" isn't a valid repository or organization name.`);

  return name;
}

function wholeNumber(id: string) {
  if (!/^[1-9]\d*$/.test(id)) throw new Error(`Not an id: ${id}`);

  return id;
}
