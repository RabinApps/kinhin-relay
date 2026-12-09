// An error's message, with its cause's when it has one (a GitHubRateLimitError keeps GitHub's
// answer there).
export function errorMessage(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);

  return cause.cause instanceof Error
    ? `${cause.message} (${errorMessage(cause.cause)})`
    : cause.message;
}
