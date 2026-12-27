import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import completedEvent from "./fixtures/gitea-job-completed.json" with { type: "json" };
import queuedEvent from "./fixtures/gitea-job-queued.json" with { type: "json" };
import claimedTask from "./fixtures/gitea-task.json" with { type: "json" };
import { forgejo } from "./forgejo.ts";
import { gitea } from "./gitea.ts";
import {
  type Forge,
  type ForgeJob,
  ForgeProblem,
  type ForgeScope,
  type RelayAnswer,
} from "./types.ts";

const SERVER = "https://gitea.example.com";
const TOKEN = "access-token";
const REPO = { ...queuedEvent.repository, has_actions: true };
const RPC = "/api/actions/runner.v1.RunnerService";

type Answer = Response | ((body: string) => Response);

let calls: { route: string; body: string; headers: Headers; redirect?: string }[] = [];
let routes = new Map<string, Answer[]>();

// Answers a route with each of its answers in turn, then keeps giving the last one.
function on(route: string, ...answers: Answer[]) {
  routes.set(route, answers);
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const json = (body: Json, status = 200) => Response.json(body, { status });
const refused = (message: string) => json({ message }, 403);

beforeEach(() => {
  calls = [];
  routes = new Map();
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const route = `${init.method} ${input.replace(SERVER, "")}`;
    const body = String(init.body ?? "");
    calls.push({ route, body, headers: new Headers(init.headers), redirect: init.redirect });
    const answers = routes.get(route);
    const answer = answers && answers.length > 1 ? answers.shift() : answers?.[0];

    if (!answer) return json({ message: `no route ${route}` }, 404);

    return answer instanceof Response ? answer.clone() : answer(body);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const open = (
  forge: Forge = gitea,
  scope: ForgeScope = { kind: "repository", name: "t/app" },
  serverUrl = SERVER,
) => forge.client({ id: "c", workspaceId: "w", forge: forge.id, serverUrl, scope, token: TOKEN });

const callsTo = (part: string) => calls.filter(({ route }) => route.includes(part));

function readJob(event: typeof queuedEvent | typeof completedEvent): ForgeJob {
  const read = gitea.readWebhook(
    new Headers({ "x-gitea-event": "workflow_job" }),
    JSON.stringify(event),
    {
      serverUrl: SERVER,
    },
  );

  if (read?.kind !== "job") throw new Error("not a job");

  return read.job;
}

describe("webhooks", () => {
  test("a signature by the connection's secret is accepted, any other isn't", async () => {
    const body = '{"a":1}';
    const signature = createHmac("sha256", "secret").update(body).digest("hex");
    const headers = new Headers({ "x-gitea-signature": signature });

    expect(await gitea.verifyWebhook(headers, body, "secret")).toBe(true);
    expect(await gitea.verifyWebhook(headers, `${body} `, "secret")).toBe(false);
    expect(await gitea.verifyWebhook(headers, body, "other")).toBe(false);
    expect(await gitea.verifyWebhook(new Headers(), body, "secret")).toBe(false);
  });

  test("a queued job", () => {
    expect(readJob(queuedEvent)).toEqual({
      externalId: "5",
      runExternalId: "3",
      runAttempt: 1,
      repo: { externalId: "4", fullName: "t/app", private: true, url: `${SERVER}/t/app` },
      name: "relay",
      workflow: null,
      status: "queued",
      conclusion: null,
      labels: ["kinhin-relay"],
      runnerName: null,
      headBranch: "main",
      headSha: queuedEvent.workflow_job.head_sha,
      createdAt: "2026-12-27T21:50:52.000Z",
      startedAt: null,
      completedAt: null,
      url: `${SERVER}/t/app/actions/runs/3/jobs/5`,
      runUrl: `${SERVER}/t/app/actions/runs/3`,
    });
  });

  test("a finished job", () => {
    const job = readJob(completedEvent);

    expect(job).toMatchObject({ name: "test", status: "completed", conclusion: "success" });
    expect(job.completedAt).toMatch(/^2026-/);
  });

  test("a link to another site isn't kept", () => {
    const job = readJob({
      ...queuedEvent,
      workflow_job: { ...queuedEvent.workflow_job, html_url: "javascript:alert(1)" },
    });

    expect(job.url).toBe(`${SERVER}/t/app/actions/runs/3`);
  });

  test("a job that waits for approval, another event and a broken body are ignored", () => {
    const read = (event: string, body: string) =>
      gitea.readWebhook(new Headers({ "x-gitea-event": event }), body, { serverUrl: SERVER });

    const waiting = {
      ...queuedEvent,
      workflow_job: { ...queuedEvent.workflow_job, status: "waiting" },
    };

    expect(read("workflow_job", JSON.stringify(waiting))).toBeNull();
    expect(read("push", JSON.stringify(queuedEvent))).toBeNull();
    expect(read("workflow_job", "{")).toBeNull();
  });

  test("Forgejo's job events are read, and its others mean a scan", () => {
    const read = (event: string) =>
      forgejo.readWebhook(new Headers({ "x-gitea-event": event }), JSON.stringify(queuedEvent), {
        serverUrl: SERVER,
      });

    expect(read("workflow_job")).toMatchObject({ kind: "job", job: { externalId: "5" } });
    expect(read("push")).toEqual({ kind: "scan" });
  });
});

describe("check", () => {
  const hooks = "POST /api/v1/repos/t/app/hooks";
  const registration = "POST /api/v1/repos/t/app/actions/runners/registration-token";

  beforeEach(() => {
    on("GET /api/v1/version", json({ version: "28.0.0" }));
    on("GET /api/v1/repos/t/app", json(REPO));
    on("GET /api/v1/repos/T/APP", json(REPO));
    on(hooks, json({ message: "Missing config option: url" }, 422));
    on(registration, json({ token: "registration" }));
  });

  test("answers the version and the scope as the server spells it", async () => {
    const client = open(gitea, { kind: "repository", name: "T/APP" });

    expect(await client.check()).toEqual({
      version: "28.0.0",
      scope: { kind: "repository", name: "t/app" },
    });
  });

  test.each([
    [gitea, "1.27.3", /Relay needs Gitea 28\.0 or newer/],
    [forgejo, "14.0.2+gitea-1.22.0", /Relay needs Forgejo 15\.0 or newer/],
    [gitea, "15.0.0+gitea-1.22.0", /runs Forgejo\. Connect it as Forgejo/],
    [forgejo, "28.0.0", /runs Gitea\. Connect it as Gitea/],
  ])("refuses %o on %s", async (forge, version, message) => {
    on("GET /api/v1/version", json({ version }));

    await expect(open(forge).check()).rejects.toThrow(message);
  });

  test("an address that isn't a Gitea server", async () => {
    on("GET /api/v1/version", new Response("<html>"));
    await expect(open().check()).rejects.toThrow(/no Gitea server at/);
  });

  test("a rejected token", async () => {
    on("GET /api/v1/version", json({ message: "invalid username, password or token" }, 401));
    await expect(open().check()).rejects.toThrow(/didn't accept the access token/);
  });

  test("names the permission a token lacks, and all it needs", async () => {
    const scope = { kind: "organization", name: "acme" } as const;
    on("GET /api/v1/orgs/acme", json({ name: "Acme" }));
    on("POST /api/v1/orgs/Acme/hooks", json({ message: "Missing config option: url" }, 422));
    on(
      "POST /api/v1/repos/kinhin-relay-check/kinhin-relay-check/hooks",
      refused(
        "token does not have at least one of required scope(s), required=[write:repository], token scope=write:organization",
      ),
    );

    await expect(open(gitea, scope).check()).rejects.toThrow(
      'missing the "repository" permission. Create a new token with "organization" and "repository" set to "Read and Write"',
    );
  });

  test("a token whose user doesn't own the repository", async () => {
    on(registration, refused("user should be the owner of the repo"));
    await expect(open().check()).rejects.toThrow(/must own this repository/);
  });

  test("Actions turned off", async () => {
    on("GET /api/v1/repos/t/app", json({ ...REPO, has_actions: false }));
    await expect(open().check()).rejects.toThrow(/Actions is turned off/);
  });

  test.each(["t/..", "t/a/b", "t", "t/a?b"])("a name that isn't one: %s", async (name) => {
    await expect(open(gitea, { kind: "repository", name }).check()).rejects.toThrow(ForgeProblem);
    expect(calls).toHaveLength(1);
  });
});

describe("requests", () => {
  const redirect = (location: string) => new Response(null, { status: 307, headers: { location } });

  test("a renamed repository is followed on the same server", async () => {
    on("GET /api/v1/repos/t/old", redirect("/api/v1/repos/t/app"));
    on("GET /api/v1/repos/t/app", json(REPO));

    expect(await open().repo("t/old")).toMatchObject({ fullName: "t/app" });
  });

  test("a redirect to another host never gets the token", async () => {
    on("GET /api/v1/repos/t/app", redirect("https://gitea.example.com.evil.test/api"));

    await expect(open().repo("t/app")).rejects.toThrow(ForgeProblem);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe("manual");
  });

  test("a huge answer is refused", async () => {
    on("GET /api/v1/repos/t/app", new Response("x".repeat(9 * 1024 * 1024)));
    await expect(open().repo("t/app")).rejects.toThrow(/too large/);
  });

  test("a repository the token can't see", async () => {
    expect(await open().repo("t/none")).toBeNull();
  });

  test("the server's webhook covers existing repositories too", async () => {
    on("POST /api/v1/admin/hooks", json({ id: 7 }, 201));
    const client = open(gitea, { kind: "server", name: "" });

    expect(await client.addWebhook("https://relay.example.com/hook", "secret")).toBe("7");
    expect(JSON.parse(calls[0]?.body ?? "")).toMatchObject({
      events: ["workflow_job"],
      config: { secret: "secret", is_system_webhook: "true" },
    });
  });

  test("removing what's already gone is fine", async () => {
    await open().removeWebhook("7");
    await open().removeRunner("t/app", { id: "7" });
    expect(calls.map(({ route }) => route)).toEqual([
      "DELETE /api/v1/repos/t/app/hooks/7",
      "DELETE /api/v1/repos/t/app/actions/runners/7",
    ]);
  });
});

describe("waiting jobs", () => {
  const list = "/api/v1/orgs/acme/actions/jobs?status=queued&limit=50";
  const scope = { kind: "organization", name: "acme" } as const;

  test("Gitea: reads every page and keeps the label's jobs", async () => {
    const entry = (id: number, labels: string[]) => ({ ...queuedEvent.workflow_job, id, labels });
    const others = Array.from({ length: 49 }, (_, index) => entry(100 + index, ["linux"]));
    on(
      `GET ${list}&page=1`,
      json({ total_count: 51, jobs: [entry(1, ["kinhin-relay"]), ...others] }),
    );
    on(`GET ${list}&page=2`, json({ total_count: 51, jobs: [entry(2, ["kinhin-relay"])] }));
    on("GET /api/v1/repos/t/app", json(REPO));

    const jobs = await open(gitea, scope).waitingJobs("kinhin-relay");

    expect(jobs.map(({ externalId, repo }) => [externalId, repo.fullName])).toEqual([
      ["1", "t/app"],
      ["2", "t/app"],
    ]);
    expect(callsTo("/repos/t/app")).toHaveLength(1);
  });

  test("Gitea: a job is queued only while the server says so", async () => {
    const job = { repo: "t/app", externalId: "5", runExternalId: "3", label: "rr-1" };
    on(
      "GET /api/v1/repos/t/app/actions/jobs/5",
      json({ status: "queued" }),
      json({ status: "in_progress" }),
    );

    expect(await open().isQueued(job)).toBe(true);
    expect(await open().isQueued(job)).toBe(false);
    expect(await open().isQueued({ ...job, externalId: "6" })).toBe(false);
  });

  const waiting = {
    id: 9,
    name: "relay",
    runs_on: ["kinhin-relay"],
    status: "waiting",
    repo_id: 4,
  };

  test("Forgejo: asks by label and looks the repository up", async () => {
    on(
      "GET /api/v1/orgs/acme/actions/runners/jobs?labels=kinhin-relay",
      json([waiting, { ...waiting, id: 10, status: "running" }]),
    );
    on("GET /api/v1/repositories/4", json(REPO));

    expect(await open(forgejo, scope).waitingJobs("kinhin-relay")).toMatchObject([
      { externalId: "9", status: "queued", repo: { fullName: "t/app", private: true } },
    ]);
  });

  test("Forgejo: the server-wide list, at its older address", async () => {
    on("GET /api/v1/admin/runners/jobs?labels=rr-1", json([waiting]));
    on("GET /api/v1/repositories/4", json(REPO));

    expect(await open(forgejo, { kind: "server", name: "" }).waitingJobs("rr-1")).toHaveLength(1);
  });

  test("Forgejo: a job is queued while its label's list has it", async () => {
    const job = { repo: "t/app", externalId: "9", runExternalId: "3", label: "rr-1" };
    on("GET /api/v1/repos/t/app/actions/runners/jobs?labels=rr-1", json([waiting]), json(null));

    expect(await open(forgejo).isQueued(job)).toBe(true);
    expect(await open(forgejo).isQueued(job)).toBe(false);
  });
});

describe("runners", () => {
  const runner = { id: "4", uuid: "runner-uuid", token: "runner-token" };
  const remove = "DELETE /api/v1/repos/t/app/actions/runners/4";
  const job = readJob(queuedEvent);

  // A task whose workflow is `edit`ed.
  function taskWith(edit: (workflow: string) => string) {
    return { ...claimedTask, workflowPayload: btoa(edit(atob(claimedTask.workflowPayload))) };
  }

  beforeEach(() => {
    on(
      "POST /api/v1/repos/t/app/actions/runners/registration-token",
      json({ token: "registration" }),
    );
    on(`POST ${RPC}/Register`, json({ runner }));
    on(`POST ${RPC}/FetchTask`, json({ tasksVersion: "1", task: claimedTask }));
    on(`POST ${RPC}/UpdateLog`, json({ ackIndex: "1" }));
    on(`POST ${RPC}/UpdateTask`, json({}));
  });

  const sent = (method: string) => JSON.parse(callsTo(`/${method}`)[0]?.body ?? "null");

  test("createRunner registers for one job on one label", async () => {
    expect(await open().createRunner("t/app", { name: "mac", label: "rr-1" })).toEqual({
      forge: "gitea",
      server: SERVER,
      ...runner,
      name: "mac",
      label: "rr-1",
    });
    expect(sent("Register")).toMatchObject({ labels: ["rr-1"], ephemeral: true });
    // The access token goes to the REST API only.
    expect(callsTo("/Register")[0]?.headers.get("authorization")).toBeNull();
  });

  test("Forgejo's registration token comes from a GET", async () => {
    const path = "/api/v1/repos/t/app/actions/runners/registration-token";
    on(`POST ${path}`, json(null, 405));
    on(`GET ${path}`, json({ token: "registration" }));

    const made = await open(forgejo).createRunner("t/app", { name: "mac", label: "rr-1" });

    expect(made).toMatchObject({ forge: "forgejo", uuid: "runner-uuid" });
  });

  test("answers the relay job with the runner", async () => {
    const decide = vi.fn(async (): Promise<RelayAnswer> => ({ runner: "rr-1" }));

    expect(await open().answerRelayJob(job, decide)).toBe("answered");
    expect(decide).toHaveBeenCalledWith({
      repo: "t/app",
      runExternalId: "2",
      runAttempt: 1,
      workflow: "CI",
      jobName: "relay",
      inputs: { machine: "self-hosted, linux", fallback: "ubuntu-latest", cpus: "4" },
      startedBy: "t",
    });
    expect(sent("UpdateLog").rows[0].content).toBe("Kinhin Relay picked the runner rr-1");
    expect(sent("UpdateTask")).toMatchObject({
      state: { id: "3", result: "RESULT_SUCCESS", steps: [{ result: "RESULT_SUCCESS" }] },
      outputs: { runner: "rr-1" },
    });
    // The server drops the runner with its job, so the log has to come first.
    expect(calls.at(-1)?.route).toContain("UpdateTask");
    expect(callsTo("DELETE")).toHaveLength(0);
  });

  test("fills an output the workflow gave another name", async () => {
    const task = taskWith((text) => text.replace("runner: ${{", "where: ${{"));
    on(`POST ${RPC}/FetchTask`, json({ task }));
    await open().answerRelayJob(job, async () => ({ runner: "rr-1" }));

    expect(sent("UpdateTask").outputs).toEqual({ runner: "rr-1", where: "rr-1" });
  });

  test("an error fails the job with each line in its log", async () => {
    await open().answerRelayJob(job, async () => ({ error: "No machine is online.\nStart one." }));

    expect(sent("UpdateLog").rows.map((row: { content: string }) => row.content)).toEqual([
      "::error::No machine is online.",
      "::error::Start one.",
    ]);
    expect(sent("UpdateTask")).toMatchObject({ state: { result: "RESULT_FAILURE" }, outputs: {} });
  });

  test.each([
    ["an expression", "ubuntu-latest", '"${{ matrix.os }}"', /"fallback" input is an expression/],
    ["a list", "ubuntu-latest", "[a, b]", /"fallback" input must be plain text/],
    ["no relay step", "kinhin-relay-actions@v1", "kinhin-relay-actions/checks/x@v1", /no step/],
  ])("%s fails the job without asking", async (_, from, to, reason) => {
    const decide = vi.fn();
    on(`POST ${RPC}/FetchTask`, json({ task: taskWith((text) => text.replace(from, to)) }));

    expect(await open().answerRelayJob(job, decide)).toBe("answered");
    expect(decide).not.toHaveBeenCalled();
    expect(sent("UpdateLog").rows[0].content).toMatch(reason);
    expect(sent("UpdateTask").state.result).toBe("RESULT_FAILURE");
  });

  test("a failure to decide ends the job and is passed on", async () => {
    const answering = open().answerRelayJob(job, async () => {
      throw new Error("database");
    });

    await expect(answering).rejects.toThrow("database");
    expect(sent("UpdateTask").state.result).toBe("RESULT_FAILURE");
  });

  test("a job cancelled while claimed counts as answered", async () => {
    const gone = json({ code: "unknown", message: "unregistered runner" }, 500);
    on(`POST ${RPC}/UpdateLog`, gone);
    on(`POST ${RPC}/UpdateTask`, gone);

    expect(await open().answerRelayJob(job, async () => ({ runner: "rr-1" }))).toBe("answered");
  });

  test("a job another delivery answered leaves no runner behind", async () => {
    on(`POST ${RPC}/FetchTask`, json({ tasksVersion: "1" }));
    on("GET /api/v1/repos/t/app/actions/jobs/5", json({ status: "completed" }));

    expect(await open().answerRelayJob(job, vi.fn())).toBe("none");
    expect(callsTo("/FetchTask")).toHaveLength(1);
    expect(calls.at(-1)?.route).toBe(remove);
  });

  test("a job that's still queued is asked for again, and not forever", async () => {
    vi.useFakeTimers();
    on(`POST ${RPC}/FetchTask`, json({ tasksVersion: "1" }));
    on("GET /api/v1/repos/t/app/actions/jobs/5", json({ status: "queued" }));
    const answering = open().answerRelayJob(job, vi.fn());
    await vi.advanceTimersByTimeAsync(20_000);

    expect(await answering).toBe("none");
    expect(callsTo("/FetchTask").length).toBeGreaterThan(5);
    expect(calls.at(-1)?.route).toBe(remove);
  });

  test("a failed claim removes the runner too", async () => {
    on(`POST ${RPC}/FetchTask`, json({ message: "pick task" }, 500));

    await expect(open().answerRelayJob(job, vi.fn())).rejects.toThrow(/FetchTask failed/);
    expect(calls.at(-1)?.route).toBe(remove);
  });

  test("a job that wants more than the relay label isn't claimed", async () => {
    const both = { ...job, labels: ["kinhin-relay", "linux"] };

    expect(await open().answerRelayJob(both, vi.fn())).toBe("none");
    expect(calls).toHaveLength(0);
  });
});
