import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { blacksmith, jobsSince, nextCursor } from "./blacksmith.ts";
import { boat, boatLimits } from "./boat.ts";
import { depot } from "./depot.ts";
import { groundbox, groundboxAccount, parseAccount } from "./groundbox.ts";
import { connectStream, envelope, namespace } from "./namespace.ts";
import { type AdapterContext, ProviderApiError, ProviderAuthError } from "./types.ts";
import { warpbuild } from "./warpbuild.ts";
import { stub } from "../../../testing.ts";
import type { Json, JsonObject } from "@kinhin-relay/api-types";

// The fixtures follow each provider's published schema (Depot's OpenAPI spec, Namespace's protos,
// WarpBuild's API reference). None is a captured response yet: check them against a real account.
const fixture = <T = Json>(name: string): T =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url).href), "utf8"),
  );

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: Json | undefined;
}

/** A fetch that answers each call with the next response, and records what it was asked. */
function fakeFetch(responses: (Response | (() => Response))[]) {
  const calls: Call[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    const raw = init?.body;
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      // JSON bodies are text; a Connect stream sends bytes, which the tests don't read.
      body: raw == null || raw instanceof Object ? undefined : JSON.parse(String(raw)),
    });
    const next = responses.shift();

    if (!next) throw new Error(`unexpected call to ${String(input)}`);

    return next instanceof Response ? next : next();
  };

  return { fetcher, calls };
}

const json = <Body>(body: Body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ctx = (fetcher: typeof fetch, options: Record<string, string> = {}): AdapterContext => ({
  token: "tok_secret",
  options,
  fetch: fetcher,
});

const window = { start: new Date("2026-11-12T00:00:00Z"), end: new Date("2026-11-13T00:00:00Z") };

describe("Depot", () => {
  test("verify lists connections with the token as a bearer and names the GitHub account", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("depot-connections.json"))]);
    expect(await depot.verify(ctx(fetcher))).toEqual({ accountName: "acme" });
    expect(calls[0]!.url).toBe(
      "https://api.depot.dev/depot.core.v1.GithubActionsService/ListGithubActionsConnections",
    );
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
    expect(calls[0]!.headers.get("connect-protocol-version")).toBe("1");
  });

  test("usage pages through finished jobs in the window", async () => {
    const { fetcher, calls } = fakeFetch([
      json(fixture("depot-jobs-page-1.json")),
      json(fixture("depot-jobs-page-2.json")),
    ]);

    const usage = await depot.usage(ctx(fetcher), window);
    expect(calls.map((call) => call.body)).toEqual([
      {
        timeRange: { startAt: "2026-11-12T00:00:00.000Z", endAt: "2026-11-13T00:00:00.000Z" },
        statuses: ["GITHUB_ACTIONS_JOB_STATUS_FINISHED"],
        pageSize: 250,
      },
      expect.objectContaining({ pageToken: "page-2" }),
    ]);
    expect(usage.days).toEqual([]);
    // The job without a GitHub id is left out.
    expect(usage.jobs).toEqual([
      {
        jobId: "41000000001",
        runId: "18000000001",
        repository: "acme/widgets",
        jobName: "test (ubuntu)",
        runnerLabel: "depot-ubuntu-24.04-4",
        startedAt: new Date("2026-11-12T10:00:04Z"),
        finishedAt: new Date("2026-11-12T10:03:10Z"),
        billableSeconds: 186,
        queueSeconds: 4,
        costUsd: null,
      },
      expect.objectContaining({ jobId: "41000000002", billableSeconds: 38, queueSeconds: 2 }),
    ]);
  });

  test("a refused token is a ProviderAuthError; other failures are ProviderApiError", async () => {
    const refused = fakeFetch([json({ code: "unauthenticated" }, 401)]);
    await expect(depot.verify(ctx(refused.fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
    const down = fakeFetch([new Response("bad gateway", { status: 502 })]);
    await expect(depot.verify(ctx(down.fetcher))).rejects.toBeInstanceOf(ProviderApiError);
  });
});

/** A Connect server-stream body: each message enveloped, then the end message. */
function streamBody(messages: Json[], end: Json = {}) {
  const parts = [
    ...messages.map((m) => envelope(0, new TextEncoder().encode(JSON.stringify(m)))),
    envelope(2, new TextEncoder().encode(JSON.stringify(end))),
  ];

  return new Blob(parts);
}

describe("Namespace", () => {
  test("verify reads today's usage from the region's Compute endpoint", async () => {
    const { fetcher, calls } = fakeFetch([json({ perDay: [] })]);
    expect(await namespace.verify(ctx(fetcher, { region: "eu" }))).toEqual({ accountName: null });
    expect(calls[0]!.url).toBe(
      "https://eu.compute.namespaceapis.com/namespace.cloud.compute.v1beta.UsageService/GetUsage",
    );
  });

  test("an unknown region falls back to us", async () => {
    const { fetcher, calls } = fakeFetch([json({ perDay: [] })]);
    await namespace.verify(ctx(fetcher, { region: "mars" }));
    expect(new URL(calls[0]!.url).host).toBe("us.compute.namespaceapis.com");
  });

  test("usage reads unit minutes per day and each instance's GitHub job", async () => {
    const { fetcher, calls } = fakeFetch([
      json(fixture("namespace-usage.json")),
      new Response(streamBody(fixture<Json[]>("namespace-report.json"))),
    ]);

    const usage = await namespace.usage(ctx(fetcher, { region: "us" }), window);

    expect(calls[0]!.body).toEqual({
      periodStart: { year: 2026, month: 11, day: 12 },
      periodEnd: { year: 2026, month: 11, day: 13 },
    });
    expect(calls[1]!.headers.get("content-type")).toBe("application/connect+json");

    expect(usage.days).toContainEqual({
      day: new Date("2026-11-11T00:00:00Z"),
      unit: "unit_minutes",
      quantity: 1040,
      costUsd: null,
    });
    expect(usage.days).toContainEqual({
      day: new Date("2026-11-12T00:00:00Z"),
      unit: "wall_minutes",
      quantity: 120,
      costUsd: null,
    });
    // The builder instance served no GitHub job.
    expect(usage.jobs).toEqual([
      {
        jobId: "42000000001",
        runId: "19000000001",
        repository: "acme/widgets",
        jobName: "build",
        runnerLabel: "namespace-profile-default",
        startedAt: new Date("2026-11-12T10:00:00Z"),
        finishedAt: new Date("2026-11-12T10:04:50Z"),
        // The instance ran from 09:59:55 to 10:05:00.
        billableSeconds: 305,
        queueSeconds: 20,
        costUsd: null,
      },
      expect.objectContaining({ jobId: "42000000002", billableSeconds: 120, queueSeconds: 7 }),
    ]);
  });

  test("an error in the stream's end message is thrown, refused tokens as ProviderAuthError", async () => {
    const refused = fakeFetch([
      new Response(streamBody([], { error: { code: "unauthenticated", message: "bad token" } })),
    ]);

    await expect(
      connectStream(ctx(refused.fetcher), "https://us.compute.namespaceapis.com/x", {}),
    ).rejects.toBeInstanceOf(ProviderAuthError);

    const cut = fakeFetch([new Response(envelope(0, new TextEncoder().encode("{}")))]);
    await expect(
      connectStream(ctx(cut.fetcher), "https://us.compute.namespaceapis.com/x", {}),
    ).rejects.toThrow("ended without an end message");
  });
});

describe("WarpBuild", () => {
  test("verify reads a day of the CI billing report", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("warpbuild-billing.json"))]);
    expect(await warpbuild.verify(ctx(fetcher))).toEqual({ accountName: null });
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://api.warpbuild.com/api/v1/reports/billing/ci");
    expect(url.searchParams.get("per_page")).toBe("1");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("usage pages through billed jobs and keeps the daily chart", async () => {
    const { fetcher, calls } = fakeFetch([
      json(fixture("warpbuild-billing.json")),
      json(fixture("warpbuild-billing-page-2.json")),
    ]);

    const usage = await warpbuild.usage(ctx(fetcher), window);
    expect(calls.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2"]);
    expect(new URL(calls[0]!.url).searchParams.get("start_date")).toBe("2026-11-12T00:00:00.000Z");
    expect(usage.jobs).toEqual([
      {
        jobId: "43000000001",
        runId: "20000000001",
        repository: "acme/widgets",
        jobName: "build",
        runnerLabel: "warp-ubuntu-latest-x64-4x",
        startedAt: null,
        finishedAt: new Date("2026-11-12T10:00:00Z"),
        billableSeconds: 240,
        queueSeconds: null,
        costUsd: 0.032,
      },
      expect.objectContaining({ jobId: "43000000002", costUsd: 0.008 }),
    ]);
    expect(usage.days).toEqual([
      { day: new Date("2026-11-11T00:00:00Z"), unit: "jobs", quantity: 3, costUsd: 0.12 },
      { day: new Date("2026-11-12T00:00:00Z"), unit: "jobs", quantity: 2, costUsd: 0.06 },
    ]);
  });

  test("a refused key is a ProviderAuthError", async () => {
    const { fetcher } = fakeFetch([json({ error: "invalid api key" }, 401)]);
    await expect(warpbuild.verify(ctx(fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
  });
});

describe("Blacksmith", () => {
  // Captured from a real organization's `blacksmith usage` and `blacksmith jobs list` output, which
  // carries the API's answers under the same field names.
  const usage = fixture("blacksmith-usage.json");
  const jobs = fixture<{ jobs: JsonObject[]; next_cursor: string }>("blacksmith-jobs.json");
  const whoami = { installation_model_id: 448505, org: "kinhin-relay" };
  const API = "https://backend.blacksmith.sh/api/cli";

  test("verify asks /whoami with the org token as a bearer, and names its organization", async () => {
    const { fetcher, calls } = fakeFetch([json(whoami)]);
    expect(await blacksmith.verify(ctx(fetcher))).toEqual({ accountName: "kinhin-relay" });
    expect(calls.map((call) => call.url)).toEqual([`${API}/whoami`]);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("usage keeps billable and runtime minutes per day, and each job in the window", async () => {
    // A job from before the window, and the same job again on a second page.
    const old = { job_id: 1, created_at: "2026-11-18T10:00:00Z", billable_minutes: 2 };

    const { fetcher, calls } = fakeFetch([
      json(whoami),
      json(usage),
      json(jobs),
      json({ jobs: [jobs.jobs[0], old], next_cursor: "next" }),
    ]);

    const window = {
      start: new Date("2026-11-19T12:00:00Z"),
      end: new Date("2026-11-20T18:59:41.500Z"),
    };

    const result = await blacksmith.usage(ctx(fetcher), window);
    expect(calls.map((call) => call.url)).toEqual([
      `${API}/whoami`,
      // Whole days, from the window's UTC midnight.
      `${API}/installations/448505/usage/actions?start_time=2026-11-19T00%3A00%3A00Z&end_time=2026-11-20T18%3A59%3A41Z&breakdown_by=day`,
      `${API}/installations/448505/jobs?since=7d&limit=100`,
      `${API}/installations/448505/jobs?since=7d&limit=100&cursor=${jobs.next_cursor}`,
    ]);
    expect(result.days.slice(0, 2)).toEqual([
      {
        day: new Date("2026-11-13T00:00:00Z"),
        unit: "billable_minutes",
        quantity: 8,
        costUsd: 0.016,
      },
      {
        day: new Date("2026-11-13T00:00:00Z"),
        unit: "runtime_minutes",
        quantity: 2,
        costUsd: null,
      },
    ]);
    expect(result.jobs.map((job) => job.jobId)).toHaveLength(5);
    expect(result.jobs[0]).toEqual({
      jobId: "136072852458",
      runId: "44671361640",
      repository: "kinhin-relay/kinhin-relay",
      jobName: "Apply migrations to production D1",
      runnerLabel: "blacksmith-4vcpu-ubuntu-2404",
      startedAt: new Date("2026-11-20T03:59:59Z"),
      finishedAt: new Date("2026-11-20T04:00:23Z"),
      // 24 seconds on 4 vCPU bills 4 minutes.
      billableSeconds: 240,
      queueSeconds: null,
      costUsd: null,
    });
  });

  test("paging stops once a page reaches back before the window", () => {
    const start = new Date("2026-11-20T00:00:00Z");
    const page = (createdAt: string) => ({ jobs: [{ created_at: createdAt }], next_cursor: "c" });

    expect(nextCursor(page("2026-11-20T01:00:00Z"), start)).toBe("c");
    expect(nextCursor(page("2026-11-19T23:00:00Z"), start)).toBeNull();
    expect(nextCursor({ jobs: [], next_cursor: "" }, start)).toBeNull();
  });

  test("jobs reach back by the smallest lookback that covers the window", () => {
    const now = new Date("2026-11-20T19:00:00Z");
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

    expect(jobsSince(hoursAgo(24), now)).toBe("24h");
    expect(jobsSince(hoursAgo(25), now)).toBe("7d");
    expect(jobsSince(hoursAgo(10 * 24), now)).toBe("14d");
    expect(jobsSince(hoursAgo(89 * 24), now)).toBe("30d");
  });

  test("a refused token is a ProviderAuthError; an answer without an installation is a ProviderApiError", async () => {
    const refused = fakeFetch([json({ error: "unauthorized" }, 401)]);
    await expect(blacksmith.verify(ctx(refused.fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
    const odd = fakeFetch([json({ org: "kinhin-relay" })]);
    await expect(blacksmith.verify(ctx(odd.fetcher))).rejects.toBeInstanceOf(ProviderApiError);
  });
});

describe("Boat", () => {
  test("reads each window's starts left from /limits with the key as a bearer", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("boat-limits.json"))]);
    expect(await boatLimits(ctx(fetcher))).toEqual({
      minute: { remaining: 9, limit: 12 },
      hour: { remaining: 48, limit: 60 },
      day: { remaining: 153, limit: 200 },
    });
    expect(calls[0]!.url).toBe("https://boat.dev/api/v1/limits");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("an unlimited account has no windows", async () => {
    const unlimited = {
      ok: true,
      starts: { unlimited: true, minute: null, hour: null, day: null },
    };

    const { fetcher } = fakeFetch([json(unlimited), json(unlimited)]);
    expect(await boatLimits(ctx(fetcher))).toEqual({ minute: null, hour: null, day: null });
    // Still a working key.
    expect(await boat.verify(ctx(fetcher))).toEqual({ accountName: null });
  });

  test("a refused key is a ProviderAuthError, and a sync stores nothing", async () => {
    const refused = { ok: false, status: 401, code: "unauthorized", message: "Unauthorized" };
    const { fetcher } = fakeFetch([json(refused, 401)]);
    await expect(boat.verify(ctx(fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
    expect(await boat.usage(ctx(fetch), window)).toEqual({ jobs: [], days: [] });
  });
});

describe("Groundbox", () => {
  test("reads the account's free minutes, spend and caps from /account with the key as a bearer", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("groundbox-account.json"))]);
    expect(await groundboxAccount(ctx(fetcher))).toEqual({
      team: "acme",
      plan: "free",
      status: "active",
      freeMinutes: {
        included: 3000,
        used: 1240.5,
        left: 1759.5,
        periodStart: "2026-11-01T00:00:00.000Z",
      },
      balanceUsd: 5,
      ciSpentUsd: 0,
      caps: { dailyUsd: null, spentTodayUsd: 0, monthlyUsd: 20, spentThisMonthUsd: 0 },
    });
    expect(calls[0]!.url).toBe("https://api.groundbox.dev/v1/account");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("verify names the team after reading both /account and the ledger", async () => {
    const urls: string[] = [];

    const fetcher: typeof fetch = async (input) => {
      urls.push(String(input));

      return String(input).includes("/billing/ledger")
        ? json({ data: [], next_cursor: null })
        : json(fixture("groundbox-account.json"));
    };

    expect(await groundbox.verify(ctx(fetcher))).toEqual({ accountName: "acme" });
    expect(urls.sort()).toEqual([
      "https://api.groundbox.dev/v1/account",
      "https://api.groundbox.dev/v1/billing/ledger?limit=1",
    ]);
  });

  test("verify refuses a key without billing:read, with Groundbox's reason", async () => {
    const fetcher: typeof fetch = async (input) =>
      String(input).includes("/billing/ledger")
        ? json(
            {
              error: {
                code: "missing_scope",
                message: "This key does not have the billing:read scope",
              },
            },
            403,
          )
        : json(fixture("groundbox-account.json"));

    const refused = groundbox.verify(ctx(fetcher));
    await expect(refused).rejects.toBeInstanceOf(ProviderAuthError);
    await expect(refused).rejects.toThrow(/billing:read/);
  });

  test("an answer missing fields reads as nothing known, never as a limit", () => {
    expect(parseAccount({ team: { name: "acme" } })).toEqual({
      team: "acme",
      plan: null,
      status: null,
      freeMinutes: null,
      balanceUsd: null,
      ciSpentUsd: null,
      caps: null,
    });
  });

  test("sums the ledger's CI charges into each job's cost and each day's free minutes", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("groundbox-ledger.json"))]);
    const midday = { start: new Date("2026-11-12T06:00:00Z"), end: window.end };
    const usage = await groundbox.usage(ctx(fetcher), midday);
    expect(calls[0]!.url).toBe("https://api.groundbox.dev/v1/billing/ledger?limit=200");
    expect(usage.days).toEqual([
      // The sandbox charge is left out; the day is read whole despite the mid-day window.
      {
        day: new Date("2026-11-12T00:00:00Z"),
        unit: "free_minutes",
        quantity: 12.5,
        costUsd: 0.132,
      },
    ]);
    expect(usage.jobs.map((job) => [job.jobId, job.costUsd, job.billableSeconds])).toEqual([
      ["job-2", 0.132, null],
      ["job-1", 0, null],
    ]);
  });

  test("pages the ledger until a page ends before the window", async () => {
    const entry = (at: string) => ({
      kind: "usage",
      bucket: "plan",
      amount_micros: -1_000_000,
      usage: { kind: "ci", ci_job_id: `job-${at}` },
      created_at: at,
    });

    const { fetcher, calls } = fakeFetch([
      json({ data: [entry("2026-11-12T20:00:00Z")], next_cursor: "c2" }),
      json({
        data: [entry("2026-11-12T01:00:00Z"), entry("2026-11-11T23:00:00Z")],
        next_cursor: "c3",
      }),
    ]);

    const usage = await groundbox.usage(ctx(fetcher), window);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe("https://api.groundbox.dev/v1/billing/ledger?limit=200&cursor=c2");
    expect(usage.days).toEqual([
      { day: new Date("2026-11-12T00:00:00Z"), unit: "free_minutes", quantity: 0, costUsd: 2 },
    ]);
  });
});

describe("calling fetch", () => {
  // The Workers runtime's fetch throws "Illegal invocation" when called with any `this` but the
  // global scope, as `ctx.fetch(...)` would.
  function strictFetch(this: typeof globalThis | undefined) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");

    return Promise.resolve(json(fixture("groundbox-account.json")));
  }

  test("every adapter calls it unbound, as Workers needs", async () => {
    const context = ctx(stub<typeof fetch>(strictFetch));
    expect(await groundbox.verify(context)).toEqual({ accountName: "acme" });
    // Namespace's streaming calls make their own request; the fixture isn't a stream, so the call
    // fails, but not on how fetch was called.
    await expect(connectStream(context, "https://example.test", {})).rejects.not.toThrow(
      "Illegal invocation",
    );
  });
});
