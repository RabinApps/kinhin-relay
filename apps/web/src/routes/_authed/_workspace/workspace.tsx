import { createFileRoute, redirect } from "@tanstack/react-router";
import type { JsonObject } from "@kinhin-relay/api-types";

// The GitHub App's install outcome, when GitHub sent the user back here.
interface GitHubSearch {
  github?: string;
}

// The Workspace page moved into Settings. This keeps old links and the API's
// /workspace?github=… redirects from older deploys working, notices included.
// TODO(#94): remove once nothing points here any more.
export const Route = createFileRoute("/_authed/_workspace/workspace")({
  validateSearch: (search: JsonObject): GitHubSearch => ({
    github: typeof search.github === "string" ? search.github : undefined,
  }),
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/settings/github",
      // settings/github validates the value and drops anything it doesn't know.
      search: search.github ? ({ github: search.github } as never) : {},
      replace: true,
    });
  },
});
