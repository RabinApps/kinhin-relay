// The CI file that routes a repository's jobs, for each forge besides GitHub: what the dashboard
// shows after connecting a server.
import type { ForgeId } from "@/lib/forges";

export type CiFile = {
  /** Where the file goes in the repository. */
  path: string;
  code: string;
};

const actionsWorkflow = `on: [push]

jobs:
  relay:
    runs-on: kinhin-relay
    outputs:
      runner: \${{ steps.relay.outputs.runner }}
    steps:
      - id: relay
        uses: https://github.com/RabinApps/kinhin-relay-actions@v1
        with:
          machine: self-hosted
          fallback: ubuntu-latest
  test:
    needs: relay
    runs-on: \${{ needs.relay.outputs.runner }}
    steps:
      # Your job's own steps stay as they are.
`;

/**
 * GITLAB'S CI FILE GOES HERE, and nowhere else. Return the .gitlab-ci.yml that routes a job, as
 * `{ path: ".gitlab-ci.yml", code: "…" }`. While it's null, the dashboard says it isn't ready.
 */
function gitlabCiFile(): CiFile | null {
  return null;
}

/** The CI file to add to a repository, or null while there's none to show. */
export function ciFile(forge: ForgeId): CiFile | null {
  switch (forge) {
    case "gitea":
      return { path: ".gitea/workflows/ci.yml", code: actionsWorkflow };
    case "forgejo":
      return { path: ".forgejo/workflows/ci.yml", code: actionsWorkflow };
    case "gitlab":
      return gitlabCiFile();
  }
}
