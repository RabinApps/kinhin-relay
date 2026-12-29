// Calls to a GitLab server's REST and GraphQL APIs. Every request goes to the connection's own
// server: a redirect to anywhere else is an error, so a token never leaves it.
import { z } from "zod";
import { readText } from "./read-text.ts";
import { ForgeProblem } from "./types.ts";

const TIMEOUT_MS = 15_000;

// A list page holds 100 rows, GitLab's most.
const PAGE_SIZE = 100;

/** A request GitLab answered with an error. The message never holds a token. */
export class GitLabError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ErrorBody = z.object({ message: z.unknown().optional(), error: z.unknown().optional() });

type Auth = { "private-token": string } | { "job-token": string } | Record<string, never>;

interface GitLabRequest {
  auth?: Auth;
  /** Sent as JSON. */
  json?: object;
  /** Sent as it is, for a log or an upload. */
  body?: BodyInit;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Set once a renamed project's redirect was followed, so a server can't send Relay in circles. */
  moved?: boolean;
}

export type GitLabApi = ReturnType<typeof gitlabApi>;

export function gitlabApi({ serverUrl, token }: { serverUrl: string; token: string }) {
  /** Where GitLab moved a renamed project to, if it's this server's API. */
  function movedTo(response: Response) {
    const location = response.headers.get("location");
    const api = `${serverUrl}/api`;

    return location?.startsWith(`${api}/`) ? location.slice(api.length) : null;
  }

  /** The answer, or a GitLabError for any status outside the 200s. */
  async function send(
    method: string,
    path: string,
    request: GitLabRequest = {},
  ): Promise<Response> {
    const { auth = { "private-token": token }, json, body, headers, timeoutMs } = request;

    const response = await fetch(`${serverUrl}/api${path}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs ?? TIMEOUT_MS),
      headers: {
        accept: "application/json",
        ...(json && { "content-type": "application/json" }),
        ...headers,
        ...auth,
      },
      body: json ? JSON.stringify(json) : (body ?? null),
    });

    if (response.ok) return response;

    // A project's old path answers a read with its address by id, which never redirects.
    const moved = method === "GET" && !request.moved ? movedTo(response) : null;

    if (moved) {
      await response.body?.cancel();

      return send(method, moved, { ...request, moved: true });
    }

    if (response.status === 401 && "private-token" in auth) {
      await response.body?.cancel();
      throw new ForgeProblem(
        "GitLab refused the access token. It may have expired or been revoked. Connect again with a new one.",
      );
    }

    throw new GitLabError(
      response.status,
      `GitLab answered ${method} ${path.replace(/\?.*/, "")} with ${response.status}${await reason(response)}`,
    );
  }

  async function read<T>(
    schema: z.ZodType<T>,
    path: string,
    request?: GitLabRequest & { method?: string },
  ): Promise<T> {
    const response = await send(request?.method ?? "GET", path, request);

    return schema.parse(JSON.parse(await readText(response)));
  }

  /** Every row of a list, up to `maxPages` pages of 100. */
  async function list<T>(row: z.ZodType<T>, path: string, maxPages: number): Promise<T[]> {
    const rows: T[] = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const found = await read(
        z.array(row),
        `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`,
      );

      // A server may send more than it was asked for.
      rows.push(...found.slice(0, PAGE_SIZE));

      if (found.length < PAGE_SIZE) break;
    }

    return rows;
  }

  return { send, read, list };
}

async function reason(response: Response) {
  const text = await readText(response).catch(() => "");

  try {
    const { message, error } = ErrorBody.parse(JSON.parse(text));
    const said = message ?? error;

    return said ? `: ${JSON.stringify(said).slice(0, 300)}` : "";
  } catch {
    return "";
  }
}

/** Whether GitLab answered with one of these statuses. */
export const answered = (cause: unknown, ...statuses: number[]) =>
  cause instanceof GitLabError && statuses.includes(cause.status);

/** Runs `work` on every item, a few at a time: a Worker holds six connections open at once. */
export async function eachOf<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];

  for (let i = 0; i < items.length; i += 5)
    results.push(...(await Promise.all(items.slice(i, i + 5).map(work))));

  return results;
}
