// Blacksmith has no public usage API. Its CLI's `blacksmith usage` and `blacksmith jobs list` read
// three JSON endpoints under https://backend.blacksmith.sh/api/cli with the organization token
// (`blacksmith org-token create`) as a bearer, and print what they answer under the same field
// names. This adapter calls those endpoints itself. They aren't documented, so the fixtures are
// the CLI's output for a real organization, and the CLI's own source of truth is its traffic.
//
// Blacksmith's billable minutes are minutes times vCPUs, each job rounded up to a whole minute: a
// 24-second job on 4 vCPU bills 4. Cost follows runtime instead. Jobs come with GitHub's job id
// and their billable minutes but no cost or start time, only when they were created and how long
// they ran.
import { z } from "zod";
import type { Json } from "@kinhin-relay/api-types";
import {
  type AdapterContext,
  type BillingAdapter,
  type DailyUsage,
  date,
  type JobUsage,
  MAX_PAGES,
  num,
  ProviderApiError,
  requestJson,
  text,
  utcDay,
  type UsageWindow,
} from "./types.ts";

const API = "https://backend.blacksmith.sh/api/cli";

const DAY_MS = 86_400_000;

// The jobs endpoint only takes a lookback window, not a start time.
const JOB_WINDOWS = [
  { since: "24h", ms: DAY_MS },
  { since: "7d", ms: 7 * DAY_MS },
  { since: "14d", ms: 14 * DAY_MS },
  { since: "30d", ms: 30 * DAY_MS },
] as const;

const JOBS_PAGE_SIZE = 100;

/** The smallest lookback that reaches `start`, or the longest one there is. */
export function jobsSince(start: Date, now: Date): string {
  const reach = now.getTime() - start.getTime();

  return (JOB_WINDOWS.find((window) => window.ms >= reach) ?? JOB_WINDOWS.at(-1)!).since;
}

/** A UTC time as RFC 3339 without milliseconds, the way the CLI sends it. */
const rfc3339 = (at: Date) => at.toISOString().replace(/\.\d{3}Z$/, "Z");

const get = (ctx: AdapterContext, path: string, query = new URLSearchParams()) => {
  const search = query.toString();

  return requestJson<Json>(ctx, `${API}${path}${search ? `?${search}` : ""}`);
};

// Blacksmith's JSON, read leniently: num, date and text turn a missing or mistyped field into null,
// and a part that isn't the expected object or list reads as missing.
const Field = z.json().optional().catch(undefined);

const BlacksmithUsage = z
  .object({
    daily: z
      .array(
        z.object({ date: Field, billable_minutes: Field, runtime_minutes: Field, cost_usd: Field }),
      )
      .optional()
      .catch(undefined),
  })
  .catch({});

type BlacksmithUsage = z.infer<typeof BlacksmithUsage>;

const BlacksmithJob = z.object({
  job_id: Field,
  run_id: Field,
  repository_name: Field,
  job_name: Field,
  runner_label: Field,
  billable_minutes: Field,
  duration_seconds: Field,
  created_at: Field,
});

type BlacksmithJob = z.infer<typeof BlacksmithJob>;

const BlacksmithJobPage = z
  .object({ jobs: z.array(BlacksmithJob).optional().catch(undefined), next_cursor: Field })
  .catch({});

type BlacksmithJobPage = z.infer<typeof BlacksmithJobPage>;

// Which Blacksmith installation the token belongs to, and its GitHub organization.
const WhoAmI = z.object({ installation_model_id: Field, org: Field }).catch({});

export function blacksmithDays(usage: BlacksmithUsage): DailyUsage[] {
  return (usage.daily ?? []).flatMap((row): DailyUsage[] => {
    const day = date(text(row.date) ? `${text(row.date)}T00:00:00Z` : undefined);

    if (!day) return [];

    return [
      {
        day: utcDay(day),
        unit: "billable_minutes",
        quantity: num(row.billable_minutes) ?? 0,
        costUsd: num(row.cost_usd),
      },
      {
        day: utcDay(day),
        unit: "runtime_minutes",
        quantity: num(row.runtime_minutes) ?? 0,
        costUsd: null,
      },
    ];
  });
}

export function blacksmithJob(job: BlacksmithJob): JobUsage | null {
  const jobId = job.job_id === undefined ? null : text(String(job.job_id));

  if (!jobId) return null;
  const createdAt = date(job.created_at);
  const duration = num(job.duration_seconds);
  const billable = num(job.billable_minutes);

  return {
    jobId,
    runId: job.run_id === undefined ? null : text(String(job.run_id)),
    repository: text(job.repository_name),
    jobName: text(job.job_name),
    runnerLabel: text(job.runner_label),
    // Blacksmith gives when the job was created, which is as close to its start as it says.
    startedAt: createdAt,
    finishedAt:
      createdAt && duration !== null ? new Date(createdAt.getTime() + duration * 1000) : null,
    billableSeconds: billable === null ? null : billable * 60,
    queueSeconds: null,
    costUsd: null,
  };
}

const utcMidnight = (at: Date) =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

/** The token's installation, which every other endpoint is under. */
async function whoami(ctx: AdapterContext) {
  const answer = WhoAmI.parse(await get(ctx, "/whoami"));
  const installation = num(answer.installation_model_id);

  if (installation === null)
    throw new ProviderApiError("Blacksmith didn't say which installation the token belongs to");

  return { installation, organization: text(answer.org) };
}

/**
 * The cursor for the next page, or null to stop: no more pages, or this page already reaches back
 * before `start` (pages come newest first).
 */
export function nextCursor(page: BlacksmithJobPage, start: Date): string | null {
  const cursor = text(page.next_cursor);

  if (!cursor) return null;

  const times = (page.jobs ?? [])
    .map((job) => date(job.created_at)?.getTime())
    .filter((time) => time !== undefined);

  return times.length > 0 && Math.min(...times) < start.getTime() ? null : cursor;
}

async function jobPages(ctx: AdapterContext, installation: number, start: Date, now: Date) {
  const since = jobsSince(start, now);
  const pages: BlacksmithJobPage[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;

  do {
    const query = new URLSearchParams({ since, limit: String(JOBS_PAGE_SIZE) });

    if (cursor) query.set("cursor", cursor);

    const page = BlacksmithJobPage.parse(
      await get(ctx, `/installations/${installation}/jobs`, query),
    );

    pages.push(page);

    if (cursor) cursors.add(cursor);

    cursor = nextCursor(page, start);
  } while (cursor && !cursors.has(cursor) && pages.length < MAX_PAGES);

  return pages;
}

export const blacksmith: BillingAdapter = {
  async verify(ctx) {
    const { organization } = await whoami(ctx);

    return { accountName: organization };
  },

  async usage(ctx, window: UsageWindow) {
    const { installation } = await whoami(ctx);
    // From the window's UTC midnight: a day is saved whole, so a day read from mid-day would
    // replace its total with a part of it (and the free-minutes count with it).
    const start = utcMidnight(window.start);

    const usage = BlacksmithUsage.parse(
      await get(
        ctx,
        `/installations/${installation}/usage/actions`,
        new URLSearchParams({
          start_time: rfc3339(start),
          end_time: rfc3339(window.end),
          breakdown_by: "day",
        }),
      ),
    );

    const seen = new Set<string>();
    const jobs: JobUsage[] = [];

    for (const page of await jobPages(ctx, installation, start, window.end)) {
      for (const raw of page.jobs ?? []) {
        const job = blacksmithJob(raw);

        // Jobs reach back by whole days, so some are older than the window.
        if (!job || seen.has(job.jobId)) continue;

        if (job.startedAt && job.startedAt < window.start) continue;
        seen.add(job.jobId);
        jobs.push(job);
      }
    }

    return { jobs, days: blacksmithDays(usage) };
  },
};
