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

const gitlabMain = `workflow:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_TAG
    - if: $CI_COMMIT_BRANCH && $CI_OPEN_MERGE_REQUESTS == null

relay:
  tags: [kinhin-relay]
  variables:
    KINHIN_MACHINE: self-hosted
    KINHIN_FALLBACK: docker # a tag of your own GitLab runners
  script: exit 1 # Relay answers this job, so the script never runs
  artifacts:
    reports:
      dotenv: kinhin-relay.env

test:
  needs: [relay]
  variables:
    RUNNER: $KINHIN_RUNNER
  trigger:
    include: .gitlab/relay/test.yml
    strategy: depend
`;

const gitlabChild = `workflow:
  rules:
    - when: always

# Your own jobs go here, each with this tag.
unit:
  tags: [$RUNNER]
  script: echo "Your job's own script"
`;

const ACTIONS_HOW =
  "Add a relay job to a repository's workflow, and point your own job's runs-on at it. The relay job picks a machine, or the fallback label when none is free.";

type CiSetup = {
  files: CiFile[];
  /** What to do with them. */
  how: string;
};

/** The CI files that route a repository's jobs, and what to do with them. */
export function ciSetup(forge: ForgeId): CiSetup {
  switch (forge) {
    case "gitea":
      return {
        files: [{ path: ".gitea/workflows/ci.yml", code: actionsWorkflow }],
        how: ACTIONS_HOW,
      };
    case "forgejo":
      return {
        files: [{ path: ".forgejo/workflows/ci.yml", code: actionsWorkflow }],
        how: ACTIONS_HOW,
      };
    case "gitlab":
      return {
        files: [
          { path: ".gitlab-ci.yml", code: gitlabMain },
          { path: ".gitlab/relay/test.yml", code: gitlabChild },
        ],
        how: "GitLab picks a job's runner before the relay job can answer, so your jobs move to a file of their own. The relay job picks a machine, or the KINHIN_FALLBACK tag when none is free, and GitLab then starts your jobs with it.",
      };
  }
}
