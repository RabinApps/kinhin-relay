import { isGitHubOutcome } from "@/lib/github";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { type JsonObject, jsonText } from "@kinhin-relay/api-types";

// The GitHub App's install outcome, when GitHub sent the user back here.
interface GitHubSearch {
  github?: string;
}

// The Workspace page moved into Settings. This keeps old links and the API's
// /workspace?github=… redirects from older deploys working, notices included.
// TODO(#94): remove once nothing points here any more.
export const Route = createFileRoute("/_authed/_workspace/workspace")({
  validateSearch: (search: JsonObject): GitHubSearch => ({
    github: jsonText(search.github),
  }),
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/settings/github",
      search: isGitHubOutcome(search.github) ? { github: search.github } : {},
      replace: true,
    });
  },
});
