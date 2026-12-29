import { isOneOf, type Json, jsonText, keysOf } from "@kinhin-relay/api-types";
import { PRODUCT_NAME } from "@kinhin-relay/brand";
// What GET /api/github/setup reports back in ?github=, in plain language.

export const githubOutcomes = {
  connected: { tone: "pass", message: "GitHub account connected." },
  updated: { tone: "pass", message: "Your changes on GitHub are saved." },
  requested: {
    tone: "warn",
    message:
      "Install request sent to the org's owners. Once one approves it, the org gets its own workspace.",
  },
  not_found: {
    tone: "warn",
    message:
      "Your GitHub account can't see that installation, so nothing was connected. Ask an org owner to give you access on GitHub.",
  },
  reauth: {
    tone: "warn",
    message:
      "Your GitHub sign-in has expired, so nothing was connected. Sign in again, then install again.",
  },
  enterprise: {
    tone: "pass",
    message: `${PRODUCT_NAME} is on your enterprise, so your org's minutes limit now uses the enterprise's shared minutes.`,
  },
  invalid: {
    tone: "warn",
    message: "GitHub didn't say which installation to connect. Try connecting again.",
  },
} as const;

export type GitHubOutcome = keyof typeof githubOutcomes;

export function isGitHubOutcome(value: Json | undefined): value is GitHubOutcome {
  return isOneOf(keysOf(githubOutcomes), jsonText(value));
}

/** Where to send the browser to install the GitHub App, coming back to `next` afterwards. */
export function githubInstallHref(next?: string) {
  return next ? `/api/github/install?next=${encodeURIComponent(next)}` : "/api/github/install";
}
