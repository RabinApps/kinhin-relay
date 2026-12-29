// A GitHub sign-in that fails on the way back lands on /login?error=<code> (apps/api/src/auth/auth.ts
// onAPIError). These helpers turn that code into words and keep the page's own query (redirect,
// an agent's signed request) so trying again picks up where the first try left off.

import { PRODUCT_NAME } from "@kinhin-relay/brand";

const ERROR_PARAMS = ["error", "error_description"];

/** Where a failed sign-in started from this page should come back to: here, minus the error. */
export function signInErrorURL() {
  const params = new URLSearchParams(window.location.search);

  for (const name of ERROR_PARAMS) params.delete(name);
  const query = params.toString();

  return `/login${query ? `?${query}` : ""}`;
}

/** Plain words for a sign-in error code, or null when there's no error. */
export function describeSignInError(code: string | undefined): string | null {
  if (!code) return null;

  switch (code) {
    case "github_busy":
      // GitHub rate-limited the sign-in (apps/api/src/github/github-busy.ts), even after a retry.
      return "GitHub is busy right now. Wait a minute and try again.";
    case "account_not_linked":
      // apps/api/src/auth/email-sign-in.ts says when the two may be joined.
      return "The email address on your GitHub account already has an account here, and GitHub hasn't verified that it's yours. Verify it on GitHub and try again, or sign in the way you did before.";
    case "access_denied":
      return "Sign-in was cancelled on GitHub.";
    case "email_not_found":
    case "unable_to_get_user_info":
      return `GitHub didn't share your account details. Try again, or check the ${PRODUCT_NAME} app's access in your GitHub settings.`;
    // An agent's sign-in request that Kinhin Relay can't accept (agent-auth.ts): trying again from
    // here won't help, the agent has to start over.
    case "invalid_client":
    case "invalid_redirect":
    case "unauthorized_client":
    case "unsupported_response_type":
    case "client_disabled":
      return "This agent's sign-in request isn't valid. Start connecting again from the agent.";
    default:
      // invalid_code, state_mismatch, please_restart_the_process and the rest: the hand-off from
      // GitHub didn't complete. Starting over fixes it.
      return "Sign-in didn't finish. Please try again.";
  }
}

/** What went wrong asking for an emailed code or using one, in plain words. */
export function describeCodeError(error: { code?: string; status: number }): string {
  if (error.status === 429)
    return "That's a lot of tries. Wait a while before you ask again, or sign in with GitHub.";

  switch (error.code) {
    case "INVALID_OTP":
    case "OTP_EXPIRED":
      return "That code is wrong or has expired. Check it, or send another one.";
    case "TOO_MANY_ATTEMPTS":
      return "You entered a wrong code too many times. Send another one.";
    case "INVALID_EMAIL":
    case "INVALID_REQUEST":
      return "Enter a full email address, such as you@example.com.";
    case "EMAIL_SIGN_IN_UNAVAILABLE":
      return "You can't sign in with an emailed code here. Sign in with GitHub instead.";
    default:
      return "Sign-in didn't finish. Please try again.";
  }
}

/**
 * Where to go after signing in: `next` when it's a path on this host, else the dashboard. Anything
 * else could be a link that sends people to another site once they sign in.
 */
export function afterSignIn(next: string | undefined): string {
  // Browsers read a backslash as a slash and drop tabs and newlines, so a path can still name another host.
  return next && /^\/(?![/\\])[^\\\t\r\n]*$/.test(next) ? next : "/runners";
}

/** Whether a path is the API's, which the browser has to load itself: the router has no such page. */
export function isApiPath(path: string): boolean {
  return path.startsWith("/api/");
}

// GitHub sometimes rate-limits the code exchange for a moment (github_busy), and a fresh sign-in
// seconds later goes through. So the sign-in page tries once more on its own, then leaves it to
// the person.
const RETRY_KEY = "rr_sign_in_retry";
const RETRY_WINDOW_MS = 2 * 60 * 1000;
export const AUTO_RETRY_DELAY_MS = 3000;

/** Whether this failed sign-in should start over on its own: at most once per two minutes. */
export function canAutoRetry(code: string | undefined): boolean {
  if (code !== "github_busy") return false;

  try {
    const last = Number(sessionStorage.getItem(RETRY_KEY));

    return !last || Date.now() - last >= RETRY_WINDOW_MS;
  } catch {
    return false;
  }
}

/** Records an automatic retry, so the next failure in the window shows the error instead. */
export function markAutoRetry() {
  try {
    sessionStorage.setItem(RETRY_KEY, String(Date.now()));
  } catch {
    // No storage: canAutoRetry already said no.
  }
}
