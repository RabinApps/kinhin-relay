---
name: kinhin-relay
description: Set up and run Kinhin Relay from the command line. Use when the user wants to run their GitHub Actions, Gitea or GitLab jobs on their own Linux computer, sign a machine in, put it online or take it offline, pause it, share it with teammates, set up kinhin-relay.yml checks, or fix a machine that isn't taking jobs. Covers the `kinhin-relay` CLI.
license: Apache-2.0
---

# Kinhin Relay CLI

Kinhin Relay routes GitHub Actions jobs to the first free runner in a workspace's runner order: the user's own machines, hosted runner providers, or GitHub-hosted runners. The `kinhin-relay` CLI connects a Linux computer as one of those machines. On a Mac, Kinhin does this instead. Workflows stay on GitHub Actions, and a routed job falls back to its usual runner when no machine is free.

To route a repo's jobs (relay jobs and `runs-on`), use the `kinhin-relay-route-jobs` skill. To answer questions about runs, runners or usage, use `kinhin-relay-ci-insights`.

## How to work

- Use the CLI. Check `kinhin-relay <command> --help` for a flag you aren't sure of instead of guessing.
- Add `--json` where a command has it (`whoami`, `init`) and read that instead of prose.
- Explain each step in a sentence before you run it.
- Machines only take jobs from private repos. Don't try to work around that.
- Leave sharing and workspaces to the user. Ask before `--share anyone`.
- For details, fetch the docs as Markdown: any page under https://relay.kinhin.dev/docs with `.md` added.

## Install

Linux, x64 or ARM64. The CLI isn't published yet, so build it with Rust:

```sh
cargo install --locked --git https://github.com/RabinApps/kinhin-relay kinhin-relay
kinhin-relay --help
```

## Sign the machine in

```sh
kinhin-relay whoami --json
```

- `status` `"ok"`: signed in. Tell the user the machine's name and workspaces.
- `status` `"signed_out"` or `"revoked"`: run `kinhin-relay login`.
- `status` `"unverified"`: the gateway couldn't be reached. Say so and try again.

```sh
kinhin-relay login
```

`login` prints a URL and a code, opens the browser, and waits (up to 30 minutes) while the user signs in with GitHub, installs the Kinhin Relay GitHub App if they haven't, and approves the machine. Give the user the URL and code before you wait. `login` exits once approved; it doesn't put the machine online.

A new machine only runs jobs the user started. If they want teammates' jobs on it too, run `kinhin-relay login --share anyone` (`--share only-me` undoes it). The user changes which workspaces it takes jobs from on the dashboard's Runners page.

## Put the machine online

`kinhin-relay connect` is the on/off switch. While it runs, the machine takes jobs. Ctrl-C takes it offline, and jobs go back to their usual runners.

`connect` keeps running, so suggest the user start it in their own terminal, where it outlives your session. If you start it, run it in the background and tell the user it stops when your session ends.

`--concurrency <n>` sets how many jobs run at once (default 2 with 8+ CPU cores, else 1). `--name` and `--share` answer the first sign-in's questions. `--events` prints one JSON event per line on stdout (state, jobs, the sign-in code) and takes `pause` or `resume` on stdin, which is easier to follow from a background process than the log. Only one `connect` runs on a computer at a time.

The machine can also run jobs from a Gitea or GitLab server the workspace is connected to. `connect` downloads that server's own runner when its first job arrives, or uses the `gitea-runner` or `gitlab-runner` (17.1 or newer) on the `PATH`. GitLab jobs need `git` and `bash` on the machine, and run directly on it even when they name an `image`. A Gitea job with `container` needs Docker. Forgejo jobs don't run on machines connected with the CLI yet.

## Everyday commands

```sh
kinhin-relay pause              # stay connected, take no new jobs
kinhin-relay resume
kinhin-relay whoami --json      # the machine, its workspaces, and whether it's online
```

## Optimized checks

A `kinhin-relay.yml` file at `.github/kinhin-relay.yml` or the repo root turns on a PR title check and linters for every pull request, with no workflow and no runner. It's read from the default branch.

```yaml
checks:
  pr-title: true
  pr-description: true
  lint: [oxlint, typos]
```

`pr-title` and `pr-description` work in every repo. `lint` is in preview for some organizations and needs the Kinhin Relay Checks App.

When you set up a repo (routing its jobs, or any CI change), offer `pr-title` and `pr-description` if it has no `kinhin-relay.yml` yet; suggest `pr-title` only if its commits already follow Conventional Commits. Suggest only linters the repo already uses or would pass. Docs: https://relay.kinhin.dev/docs/reference/repo-config.md

When a run on a pull request fails a test, the GitHub App posts one comment listing the failing tests with log links and edits it as runs finish. It's on by default; `comments: { failing-tests: false }` in the same file turns it off. Docs: https://relay.kinhin.dev/docs/reference/repo-config.md#commentsfailing-tests

The same file's `retry: true` (or `false`) turns automatic retries on or off for the repo: the Router re-runs a job whose runner failed it, never one whose own steps failed. Docs: https://relay.kinhin.dev/docs/concepts/routing.md#automatic-retries

## When something's wrong

Fetch https://relay.kinhin.dev/docs/reference/troubleshooting.md and match the error. For why one job ran where it did, use `kinhin-relay-ci-insights` or the job's **Show why** on the dashboard's Activity page.
