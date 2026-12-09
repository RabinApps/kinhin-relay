import { GitHubError } from "./github/github-api.ts";
import { isRetryable } from "./db/retry.ts";

/**
 * A failure that trying again usually fixes: GitHub answering 5xx (an outage or a blip), a dropped
 * connection or a timeout, or D1 shedding load or stalling for a few seconds. Work that retries logs these as
 * warnings and keeps `error` for when it gives up, so a short outage upstream doesn't alert.
 */
export function isTransient(cause: unknown, depth = 0): boolean {
  if (!(cause instanceof Error) || depth > 3) return false;

  if (cause instanceof GitHubError) return cause.status >= 500;

  if (isRetryable(cause)) return true;

  if (cause.name === "TimeoutError" || cause.name === "AbortError") return true;

  if (
    /network connection lost|connection (reset|refused|timed out)|fetch failed/i.test(cause.message)
  )
    return true;

  return isTransient(cause.cause, depth + 1);
}
