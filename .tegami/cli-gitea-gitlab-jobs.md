---
packages:
  "npm:kinhin-relay": minor
---

## Changes

`kinhin-relay connect` can now run jobs from Gitea and GitLab servers as well as GitHub. When the first one arrives, it downloads that server's own runner, or uses the `gitea-runner` or `gitlab-runner` you already have. GitLab jobs need `git` and `bash` on the machine. If you only run GitHub jobs, nothing new is downloaded.
