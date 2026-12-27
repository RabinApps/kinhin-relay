import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Json } from "@kinhin-relay/api-types";
import { afterEach, describe, expect, test, vi } from "vitest";
import { gitlab } from "./gitlab.ts";
import { signingToken } from "./gitlab-webhooks.ts";
import { ForgeProblem, type ForgeJob, type ForgeScope, type RelayRequest } from "./types.ts";

const SERVER = "https://gitlab.example.com";
const TOKEN = "glpat-secret";
const HOOK_URL = "https://relay.example.com/hook";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A webhook GitLab 19.7 sent, saved by a run against a real server. */
const fixture = (name: string) =>
  readFileSync(`${import.meta.dirname}/fixtures/gitlab/job-${name}.json`, "utf8");

const read = (body: string, event = "Job Hook") =>
  gitlab.readWebhook(new Headers({ "x-gitlab-event": event }), body, { serverUrl: SERVER });

interface Call {
  route: string;
  headers: Headers;
  body: BodyInit | null | undefined;
}

type Answer = Response | Json;

/** Answers each "METHOD /path" (its query left off) and records every request in order. */
function stubGitLab(routes: Record<string, Answer | ((call: Call, url: URL) => Answer)>) {
  const calls: Call[] = [];

  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const route = `${init.method} ${url.pathname.replace(/^\/api(\/v4)?/, "")}`;
    const call = { route, headers: new Headers(init.headers), body: init.body };

    calls.push(call);
    expect(url.origin).toBe(SERVER);
    expect(init.redirect).toBe("manual");
    const found = routes[route];
    const answer = found instanceof Function ? found(call, url) : found;

    if (answer === undefined) return Response.json({ message: "404 Not Found" }, { status: 404 });

    if (!(answer instanceof Response)) return Response.json(answer);
    const { status, headers: answered } = answer;

    // A copy, since a test may ask twice. Canceling a clone waits for the original.
    return new Response((await answer.clone().text()) || null, { status, headers: answered });
  });

  return calls;
}

const refuse = (status: number, message = "no") => Response.json({ message }, { status });
const routesOf = (calls: Call[]) => calls.map((call) => call.route);
const jsonOf = (call: Call | undefined): Json => JSON.parse(String(call?.body));

const client = (scope: ForgeScope = { kind: "repository", name: "acme/sub/app" }) =>
  gitlab.client({
    id: "c1",
    workspaceId: "w1",
    forge: "gitlab",
    serverUrl: SERVER,
    scope,
    token: TOKEN,
  });

const project = {
  id: 5,
  path_with_namespace: "acme/sub/app",
  visibility: "private",
  builds_access_level: "enabled",
};

const apiJob = (over: Json & object = {}) => ({
  id: 82,
  name: "relay",
  status: "pending",
  ref: "main",
  tag: false,
  tag_list: ["kinhin-relay"],
  created_at: "2026-12-27T21:56:46.934Z",
  pipeline: { id: 52, sha: "66ff", source: "push" },
  user: { username: "ada" },
  ...over,
});

function relayJob(): ForgeJob {
  const event = read(fixture("relay-pending"));

  if (event?.kind !== "scan" || !event.job) throw new Error("not a scan");

  return { ...event.job, labels: ["kinhin-relay"] };
}

describe("webhooks", () => {
  test("a queued job doesn't say its tags, so it's a scan that names the job", () => {
    expect(read(fixture("relay-pending"))).toMatchObject({
      kind: "scan",
      job: { externalId: "82", runExternalId: "52", status: "queued", labels: [], runAttempt: 1 },
    });
  });

  test("a running job of a child pipeline has its runner's tag and the run that started it", () => {
    expect(read(fixture("unit-running"))).toMatchObject({
      kind: "job",
      job: {
        externalId: "84",
        runExternalId: "52",
        name: "unit",
        status: "in_progress",
        conclusion: null,
        labels: ["rr-1"],
        repo: { externalId: "5", fullName: "acme/sub/app", private: true },
        headBranch: "main",
        startedAt: expect.stringMatching(/^2026-12-27T\d\d:\d\d:\d\d\.000Z$/),
        url: `${SERVER}/acme/sub/app/-/jobs/84`,
        runUrl: `${SERVER}/acme/sub/app/-/pipelines/52`,
      },
    });
  });

  test("a finished job has its conclusion", () => {
    expect(read(fixture("unit-success"))).toMatchObject({
      kind: "job",
      job: { status: "completed", conclusion: "success" },
    });
  });

  const changed = (change: Json & object) =>
    read(JSON.stringify({ ...JSON.parse(fixture("unit-success")), ...change }));

  test.each([
    ["failed", "script_failure", "failure"],
    ["failed", "job_execution_timeout", "timed_out"],
    ["canceled", "unknown_failure", "cancelled"],
    ["skipped", "unknown_failure", "skipped"],
  ])("%s (%s) concludes %s", (build_status, build_failure_reason, conclusion) => {
    expect(changed({ build_status, build_failure_reason })).toMatchObject({ job: { conclusion } });
  });

  test.each(["created", "manual", "scheduled", "preparing", "waiting_for_resource"])(
    "a %s job isn't queued yet",
    (build_status) => expect(changed({ build_status })).toBeNull(),
  );

  test("a retry is the next attempt", () => {
    expect(changed({ retries_count: 1 })).toMatchObject({ job: { runAttempt: 2 } });
  });

  test("a relay job in a child pipeline keeps its own run", () => {
    const { runner } = JSON.parse(fixture("unit-running"));

    expect(changed({ runner: { ...runner, tags: ["kinhin-relay"] } })).toMatchObject({
      job: { runExternalId: "53" },
    });
  });

  test("a pipeline another project started keeps its own run", () => {
    expect(changed({ source_pipeline: { project: { id: 9 }, pipeline_id: 1 } })).toMatchObject({
      job: { runExternalId: "53" },
    });
  });

  test("only a private project counts as private", () => {
    const { project: hooked } = JSON.parse(fixture("unit-running"));

    for (const visibility_level of [10, 20])
      expect(changed({ project: { ...hooked, visibility_level } })).toMatchObject({
        job: { repo: { private: false } },
      });
  });

  test("other events and broken bodies are ignored", () => {
    expect(read(fixture("unit-running"), "Push Hook")).toBeNull();
    expect(read("{")).toBeNull();
    expect(read("{}")).toBeNull();
  });

  test("a signature is checked over the id, time and body", async () => {
    const key = Buffer.from((await signingToken("s3cret")).slice("whsec_".length), "base64");
    const { createHmac } = await import("node:crypto");
    const signature = createHmac("sha256", key).update("id1.1700.{}").digest("base64");

    const headers = (value: string) =>
      new Headers({
        "webhook-id": "id1",
        "webhook-timestamp": "1700",
        "webhook-signature": value,
        // Ignored: a signed delivery stands on its signature.
        "x-gitlab-token": "s3cret",
      });

    expect(key).toHaveLength(32);
    expect(await gitlab.verifyWebhook(headers(`v1,${signature}`), "{}", "s3cret")).toBe(true);
    expect(await gitlab.verifyWebhook(headers(`v1,x v1,${signature}`), "{}", "s3cret")).toBe(true);
    expect(await gitlab.verifyWebhook(headers(`v1,${signature}`), "{ }", "s3cret")).toBe(false);
    expect(await gitlab.verifyWebhook(headers(`v1,${signature}`), "{}", "other")).toBe(false);
  });

  test("an older server's token is compared with the secret", async () => {
    const headers = new Headers({ "x-gitlab-token": "s3cret" });

    expect(await gitlab.verifyWebhook(headers, "{}", "s3cret")).toBe(true);
    expect(await gitlab.verifyWebhook(headers, "{}", "s3cre")).toBe(false);
    expect(await gitlab.verifyWebhook(new Headers(), "{}", "s3cret")).toBe(false);
  });
});

describe("check", () => {
  const good = {
    "GET /version": { version: "18.4.1-ee" },
    "GET /personal_access_tokens/self": { scopes: ["api"] },
    "GET /projects/acme%2Fsub%2Fapp": project,
    "GET /projects/5/hooks": [],
  };

  test("answers the version and the project's name as GitLab spells it", async () => {
    stubGitLab({ ...good, "GET /projects/ACME%2Fsub%2Fapp": project });

    expect(await client({ kind: "repository", name: "ACME/sub/app" }).check()).toEqual({
      version: "18.4.1-ee",
      scope: { kind: "repository", name: "acme/sub/app" },
    });
  });

  test.each<[string, Parameters<typeof stubGitLab>[0], RegExp]>([
    ["a refused token", { "GET /version": refuse(401) }, /refused the access token/],
    ["another kind of server", { "GET /version": new Response("<html>") }, /No GitLab server/],
    ["an old server", { "GET /version": { version: "17.5.2" } }, /needs GitLab 17\.6 or later/],
    ["a weak token", { "GET /personal_access_tokens/self": { scopes: ["read_api"] } }, /api scope/],
    ["a hidden project", { "GET /projects/acme%2Fsub%2Fapp": refuse(404) }, /can't see a project/],
    ["a Developer", { "GET /projects/5/hooks": refuse(403) }, /Maintainer role on acme\/sub\/app/],
    [
      "CI/CD turned off",
      { "GET /projects/acme%2Fsub%2Fapp": { ...project, builds_access_level: "disabled" } },
      /CI\/CD is turned off/,
    ],
  ])("explains %s", async (_what, routes, message) => {
    stubGitLab({ ...good, ...routes });
    const checking = client().check();

    await expect(checking).rejects.toThrow(message);
    await expect(checking).rejects.toBeInstanceOf(ForgeProblem);
  });

  test("a group needs a project the token is Maintainer of", async () => {
    const group = { ...good, "GET /groups/acme": { full_path: "Acme" } };
    const scope: ForgeScope = { kind: "organization", name: "acme" };

    stubGitLab({ ...group, "GET /groups/acme/projects": [project] });
    expect(await client(scope).check()).toMatchObject({ scope: { ...scope, name: "Acme" } });
    stubGitLab({ ...group, "GET /groups/acme/projects": [] });
    await expect(client(scope).check()).rejects.toThrow(/Maintainer role on no project in Acme/);
  });

  test("a whole server is refused", async () => {
    await expect(client({ kind: "server", name: "" }).check()).rejects.toThrow(ForgeProblem);
  });
});

describe("requests", () => {
  test("a redirect to another host is never followed", async () => {
    const calls = stubGitLab({
      "GET /projects/acme%2Fsub%2Fapp": new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.com/api/v4/projects/5" },
      }),
    });

    await expect(client().repo("acme/sub/app")).rejects.toThrow("302");
    expect(calls).toHaveLength(1);
  });

  test("a renamed project is followed once on the same server", async () => {
    const calls = stubGitLab({
      "GET /projects/acme%2Fold": new Response(null, {
        status: 301,
        headers: { location: `${SERVER}/api/v4/projects/5` },
      }),
      "GET /projects/5": project,
    });

    expect(await client().repo("acme/old")).toMatchObject({ fullName: "acme/sub/app" });
    expect(calls).toHaveLength(2);
  });

  test("an unknown project is null", async () => {
    stubGitLab({});
    expect(await client().repo("no/such")).toBeNull();
  });
});

describe("adding and removing the webhook", () => {
  test.each([
    ["19.1.0", { signing_token: expect.stringMatching(/^whsec_/) }, "token"],
    ["18.11.0", { token: "s3cret" }, "signing_token"],
  ])("GitLab %s gets the kind of secret it knows", async (version, has, lacks) => {
    const calls = stubGitLab({
      "GET /version": { version },
      "POST /projects/acme%2Fsub%2Fapp/hooks": { id: 7 },
    });

    expect(await client().addWebhook(HOOK_URL, "s3cret")).toBe("7");
    const sent = jsonOf(calls[1]);

    expect(sent).toMatchObject({ url: HOOK_URL, job_events: true, push_events: false, ...has });
    expect(sent).not.toHaveProperty(lacks);
  });

  test("a group without group webhooks gets one on each project", async () => {
    const calls = stubGitLab({
      "GET /version": { version: "19.7.0" },
      "GET /groups/acme/projects": [project, { ...project, id: 6 }],
      "GET /projects/5/hooks": [
        { id: 1, url: HOOK_URL },
        { id: 2, url: "https://other.example.com" },
      ],
      "GET /projects/6/hooks": [],
      "DELETE /projects/5/hooks/1": new Response(null, { status: 204 }),
      "POST /projects/5/hooks": { id: 8 },
      "POST /projects/6/hooks": refuse(403),
    });

    const group = client({ kind: "organization", name: "acme" });
    const id = await group.addWebhook(HOOK_URL, "s3cret");

    expect(routesOf(calls)).toContain("DELETE /projects/5/hooks/1");
    expect(routesOf(calls)).not.toContain("DELETE /projects/5/hooks/2");
    calls.length = 0;
    await group.removeWebhook(id);
    expect(routesOf(calls)).toContain("DELETE /projects/5/hooks/1");
  });

  test("removing one that's gone is fine", async () => {
    stubGitLab({ "GET /projects/acme%2Fsub%2Fapp": project });
    await client().removeWebhook("7");
  });
});

describe("finding jobs", () => {
  test("completeJob fills in the tags and keeps the parent pipeline for a routed job", async () => {
    const child = { id: 53, sha: "66ff", source: "parent_pipeline" };
    const job = relayJob();

    stubGitLab({ "GET /projects/5/jobs/82": apiJob({ tag_list: ["rr-1"], pipeline: child }) });
    expect(await client().completeJob?.(job)).toMatchObject({
      labels: ["rr-1"],
      runExternalId: "52",
    });
    stubGitLab({ "GET /projects/5/jobs/82": apiJob({ pipeline: child }) });
    expect(await client().completeJob?.(job)).toMatchObject({
      labels: ["kinhin-relay"],
      runExternalId: "53",
    });
    stubGitLab({});
    expect(await client().completeJob?.(job)).toBeNull();
  });

  test("waitingJobs keeps the jobs with the tag, their parent run and their attempt", async () => {
    const pipeline = { id: 53, sha: "66ff", source: "parent_pipeline" };
    const unit = apiJob({ id: 90, name: "unit", tag_list: ["rr-1"], pipeline });

    const calls = stubGitLab({
      "GET /projects/acme%2Fsub%2Fapp": project,
      "GET /projects/5/jobs": (_call, url) => {
        expect(url.searchParams.getAll("scope[]")).toEqual(["pending"]);

        return [unit, apiJob({ id: 91, tag_list: ["docker"] })];
      },
      "GET /projects/5/pipelines/53/jobs": [
        unit,
        { ...unit, id: 84, status: "failed" },
        { ...unit, id: 85, name: "lint" },
      ],
      "POST /graphql": {
        data: { project: { p53: { upstream: { id: "gid://gitlab/Ci::Pipeline/52" } } } },
      },
    });

    expect(await client().waitingJobs("rr-1")).toMatchObject([
      { externalId: "90", runExternalId: "52", runAttempt: 2, status: "queued" },
    ]);
    expect(calls).toHaveLength(4);
  });

  test("a group's unreadable project doesn't hide the others' jobs", async () => {
    stubGitLab({
      "GET /groups/acme/projects": [{ ...project, id: 6 }, project],
      "GET /projects/6/jobs": refuse(403),
      "GET /projects/5/jobs": [apiJob()],
      "GET /projects/5/pipelines/52/jobs": [apiJob()],
    });

    const jobs = await client({ kind: "organization", name: "acme" }).waitingJobs("kinhin-relay");

    expect(jobs).toMatchObject([{ externalId: "82", runExternalId: "52", runAttempt: 1 }]);
  });

  test("isQueued is true only while the job waits for a runner", async () => {
    const job = { repo: "acme/sub/app", externalId: "82", runExternalId: "52", label: "rr-1" };

    for (const [status, queued] of [
      ["pending", true],
      ["running", false],
      ["created", false],
    ] as const) {
      stubGitLab({ "GET /projects/acme%2Fsub%2Fapp/jobs/82": apiJob({ status }) });
      expect(await client().isQueued(job)).toBe(queued);
    }

    stubGitLab({});
    expect(await client().isQueued(job)).toBe(false);
  });
});

test("createRunner registers a runner for one project and one tag", async () => {
  const calls = stubGitLab({
    "GET /projects/acme%2Fsub%2Fapp": project,
    "POST /user/runners": { id: 9, token: "glrt-machine" },
  });

  expect(await client().createRunner("acme/sub/app", { name: "mini", label: "rr-1" })).toEqual({
    forge: "gitlab",
    server: SERVER,
    id: "9",
    uuid: null,
    token: "glrt-machine",
    name: "mini",
    label: "rr-1",
  });
  expect(jsonOf(calls[1])).toMatchObject({
    runner_type: "project_type",
    project_id: 5,
    tag_list: ["rr-1"],
    run_untagged: false,
    locked: true,
  });
  stubGitLab({});
  await client().removeRunner("acme/sub/app", { id: "9" });
});

describe("answering a relay job", () => {
  const claimed = Response.json(
    {
      id: 82,
      token: "job-token",
      variables: [
        { key: "CI_PROJECT_PATH", value: "acme/sub/app" },
        { key: "KINHIN_MACHINE", value: "macos" },
        { key: "KINHIN_MACHINE", value: "linux, x64" },
        { key: "KINHIN_FALLBACK", value: "docker" },
      ],
    },
    { status: 201 },
  );

  const routes = {
    "POST /user/runners": { id: 9, token: "glrt-relay" },
    "POST /jobs/request": claimed,
    "GET /projects/5/jobs/82": apiJob({ status: "running" }),
    "PATCH /jobs/82/trace": new Response(null, { status: 202 }),
    "POST /jobs/82/artifacts": new Response("201", { status: 201 }),
    "PUT /jobs/82": Response.json(200),
    "DELETE /runners/9": new Response(null, { status: 204 }),
  };

  const sentTo = (calls: Call[], route: string) => calls.find((call) => call.route === route);

  test("claims it, uploads the chosen tag, passes it and removes the runner", async () => {
    const calls = stubGitLab(routes);
    const asked: RelayRequest[] = [];

    const result = await client().answerRelayJob(relayJob(), async (request) => {
      asked.push(request);

      return { runner: "rr-1" };
    });

    expect(result).toBe("answered");
    expect(asked).toEqual([
      {
        repo: "acme/sub/app",
        runExternalId: "52",
        runAttempt: 1,
        workflow: null,
        jobName: "relay",
        inputs: { machine: "linux, x64", fallback: "docker" },
        startedBy: "ada",
      },
    ]);
    expect(routesOf(calls)).toEqual(Object.keys(routes));
    expect(jsonOf(sentTo(calls, "PUT /jobs/82"))).toEqual({ token: "job-token", state: "success" });

    const form = sentTo(calls, "POST /jobs/82/artifacts")?.body;
    const file = form instanceof FormData ? form.get("file") : null;

    if (!(file instanceof Blob)) throw new Error("no file");
    expect(gunzipSync(await file.arrayBuffer()).toString()).toBe("KINHIN_RUNNER=rr-1\n");

    // What a runner sends never carries the connection's access token.
    for (const route of ["POST /jobs/request", "PATCH /jobs/82/trace", "PUT /jobs/82"])
      expect(sentTo(calls, route)?.headers.has("private-token")).toBe(false);
  });

  const logOf = (calls: Call[]) => {
    const body = sentTo(calls, "PATCH /jobs/82/trace")?.body;

    return body instanceof Uint8Array ? new TextDecoder().decode(body) : "";
  };

  test("an error fails the job with the reason on one line of its log", async () => {
    const calls = stubGitLab(routes);

    await client().answerRelayJob(relayJob(), async () => ({ error: "No machine\nis online." }));
    expect(logOf(calls)).toBe("ERROR: No machine is online.\n");
    expect(jsonOf(sentTo(calls, "PUT /jobs/82"))).toMatchObject({ state: "failed" });
    expect(sentTo(calls, "POST /jobs/82/artifacts")).toBeUndefined();
  });

  test.each(["a\nEVIL=1", "$CI_JOB_TOKEN", "", " a", "a".repeat(256), "a: [b]#"])(
    "the tag %j never reaches the pipeline",
    async (runner) => {
      const calls = stubGitLab(routes);

      await client().answerRelayJob(relayJob(), async () => ({ runner }));
      expect(jsonOf(sentTo(calls, "PUT /jobs/82"))).toMatchObject({ state: "failed" });
      expect(sentTo(calls, "POST /jobs/82/artifacts")).toBeUndefined();
    },
  );

  test("when deciding throws, the job still ends and the runner goes", async () => {
    const calls = stubGitLab(routes);

    const answering = client().answerRelayJob(relayJob(), async () => {
      throw new Error("boom");
    });

    await expect(answering).rejects.toThrow("boom");
    expect(jsonOf(sentTo(calls, "PUT /jobs/82"))).toMatchObject({ state: "failed" });
    expect(sentTo(calls, "DELETE /runners/9")).toBeDefined();
  });

  test("a job canceled meanwhile counts as answered", async () => {
    const calls = stubGitLab({ ...routes, "PATCH /jobs/82/trace": refuse(403) });

    expect(await client().answerRelayJob(relayJob(), async () => ({ runner: "a" }))).toBe(
      "answered",
    );
    expect(sentTo(calls, "DELETE /runners/9")).toBeDefined();
  });

  test("none when another delivery already answered it", async () => {
    const calls = stubGitLab({
      ...routes,
      "POST /jobs/request": new Response(null, { status: 204 }),
    });

    const decide = vi.fn<() => Promise<{ runner: string }>>();

    expect(await client().answerRelayJob(relayJob(), decide)).toBe("none");
    expect(decide).not.toHaveBeenCalled();
    expect(sentTo(calls, "DELETE /runners/9")).toBeDefined();
  });

  test("asks again when GitLab was giving the job to another runner", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
    let asked = 0;

    stubGitLab({
      ...routes,
      "POST /jobs/request": () => ((asked += 1) === 1 ? refuse(409) : claimed),
      "GET /projects/5/jobs/82": apiJob(),
    });
    expect(await client().answerRelayJob(relayJob(), async () => ({ runner: "a" }))).toBe(
      "answered",
    );
    expect(asked).toBe(2);
  });

  test("cancels a job whose claim answer was lost", async () => {
    const calls = stubGitLab({
      ...routes,
      "POST /jobs/request": () => {
        throw new TypeError("network connection lost");
      },
      "GET /projects/5/jobs": [
        { id: 82, runner: { id: 9 } },
        { id: 83, runner: { id: 1 } },
      ],
      "POST /projects/5/jobs/82/cancel": {},
    });

    await expect(
      client().answerRelayJob(relayJob(), async () => ({ runner: "a" })),
    ).rejects.toThrow("network connection lost");
    expect(routesOf(calls)).toContain("POST /projects/5/jobs/82/cancel");
    expect(routesOf(calls)).not.toContain("POST /projects/5/jobs/83/cancel");
    expect(sentTo(calls, "DELETE /runners/9")).toBeDefined();
  });
});
