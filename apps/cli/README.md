# Kinhin Relay CLI

Connects a Linux machine (x64 or ARM64) to the Kinhin Relay gateway so it can
run GitHub Actions, Gitea Actions and GitLab CI jobs in your workspaces. On a Mac, use Kinhin instead.

The CLI isn't published yet. Install it with Rust:

```sh
cargo install --locked --git https://github.com/RabinApps/kinhin-relay kinhin-relay
```

Machines only take jobs from private repositories. To opt jobs in, see the
[root README](../../README.md#how-it-works) or
[docs/agent-install.md](../../docs/agent-install.md). To teach your coding
agent the CLI, see the [agent skills](../../skills).

## `kinhin-relay connect`

```sh
kinhin-relay connect
```

The first run signs you in: it shows a code and opens the dashboard, where you
name this machine and approve. The machine is yours, and it's in every workspace
you're a member of (one per GitHub account or org Kinhin Relay is installed on),
so there's no workspace to pick. `connect` prints which ones it's in. If you
aren't in one yet, say because you skipped the install or an org owner hasn't
accepted your install request, it says so and links to the install. The
machine can still go online, and it takes jobs once you're in a workspace. The machine token is
saved to `~/.kinhin-relay/machine.json` (mode 0600); later runs reuse it. The
gateway sends a new token every time `connect` comes online and the old one
stops working, so a copy of `machine.json` from a backup or a synced dotfiles
folder can't sign in as the machine.

While it runs, the machine is online: it keeps a WebSocket open to the gateway,
runs the jobs it's sent and prints what happens, including the
repo each job is from. It reconnects on its own if the connection drops. Ctrl-C
takes it offline; a job that's running stops with it. Press `p` to pause or
resume it without going offline (see `kinhin-relay pause`). The terminal tab's
title shows the machine and what it's doing, such as
`Kinhin Relay · M3P0 · Waiting for jobs`.

`connect` installs the latest GitHub runner when it starts. While it stays
open, it checks for a newer one every 6 hours, waiting until no job is running,
or going ahead after a busy day. New jobs run on the new runner, and a job
that's already running finishes on the one it started with. GitHub stops
sending jobs to a runner about 30 days after a newer release, so a machine left
connected for weeks keeps taking jobs.

Before it starts a job, `connect` checks the job's runner config: it must hold
only the files GitHub's do, every server in it must be GitHub's, over https, and
the runner must be named for that job. Anything else is refused and reported as
a failed job, so a gateway that was tampered with can't point the runner at a
server of its own or write files outside the runner. It can't tell a job the
gateway routed here from a runner it minted on a GitHub repo of its own, so the
terminal shows which repo each job is from.

Only one `connect` runs on a computer at a time; a second one stops and says
so. For an app that runs `connect` for you, `--events` writes one JSON event
per line to stdout and takes `pause` or `resume` on stdin (see `events.ts`).

If another `connect` signs in as this machine while it's online, this one stops
and says so. When that happens from a different network, the person who
approved the machine also gets an email, since someone else may have its token.

- `--server <url>` or `KINHIN_RELAY_URL` points it at another gateway. Changing it signs in again.
  It must be https, except for `localhost` while developing, since the token goes
  out on every connect.
- `--name <name>` changes the suggested machine name (default: the hostname).
- `--share only-me|anyone` sets who can run jobs on this machine without asking.
  It works on a machine that's already signed in too.
- `--concurrency <n>` sets how many jobs it runs at once. The default is 2 on a
  computer with 8 or more CPU cores, otherwise 1, and `connect` prints it. Each
  slot runs its jobs in its own copy of the runner,
  `~/.kinhin-relay/runner/<version>/slot-<n>/`, made when `connect` starts (a
  copy-on-write clone where the disk supports it). With more than one slot,
  each line of a job's output starts with its slot, such as `[slot 2]`.
- If the machine is removed in the dashboard, `connect` deletes the saved token.
  A running `connect` exits and asks you to run it again; a new one signs in
  straight away.

A new machine runs only jobs you started (`only-me`). Right after signing in,
if any of your workspaces has other members, `connect` asks "Who can run jobs on
this machine?": Only me, or Anyone in your workspaces (teammates' and bots' jobs
too). It doesn't ask when you're alone in all of them, on later runs, or without
a terminal to answer. Run `connect` or `login` with `--share` to change it later.

When you approve the machine in the browser, you pick which of your workspaces it
runs jobs in. `connect` then prints them. Change them on the Runners page.

Run inside a checkout of a private repo where no job uses Kinhin Relay yet,
`connect` first asks whether to set it up (default no). Yes runs the same picker
as [`kinhin-relay init`](#kinhin-relay-init). No is remembered for that repo in
`~/.kinhin-relay/declined-repos.json`, so it doesn't ask again; `init` still
works there. It never asks outside a repo, in a public repo, in a repo that's
already set up, or without a terminal to answer.

Jobs run in `actions/runner`, GitHub's official self-hosted runner, which is downloaded into
`~/.kinhin-relay/runner/<version>` on first connect and checked against its
SHA-256. Set `KINHIN_RELAY_HOME` to keep everything somewhere else.

### Gitea and GitLab jobs

When the gateway sends a job from a Gitea or GitLab server, `connect` starts that
server's own runner for the one job:

- **Gitea** jobs run in `gitea-runner`. If you have it on your `PATH`, `connect`
  uses yours. Otherwise it downloads version 6.2.1 from gitea.com the first time
  a Gitea job arrives, and checks it against the release's SHA-256 list. A job
  that sets `container:` runs in Docker and fails if you can't use Docker on this
  machine. `actions/cache` finds nothing saved.
- **GitLab** jobs run in `gitlab-runner` with the shell executor, so the machine
  needs `git` and `bash`. `connect` uses the `gitlab-runner` on your `PATH` if
  it's 17.1 or newer. Otherwise it downloads version 19.7.0 from GitLab the first
  time a GitLab job arrives, and checks its SHA-256. The shell executor ignores
  `image:` and `services:`, so those jobs run directly on the machine.

Like GitHub's, these jobs run as your user, directly on the machine. They work in
`~/.kinhin-relay/runner/forge-slot-<n>/`, which `connect` empties after each job.
Of your environment, the runner gets only `HOME`, `PATH` and a few others.

The gateway sends a runner that's already registered for one job. `connect`
refuses it unless it's named for that job and its server's address uses https.
Plain http works only for a server on this machine or a private network. The
runner's token stays in a file only your user can read, and `connect` hides it in
the runner's output.

If no job arrives within 5 minutes, usually because someone cancelled it,
`connect` stops the runner, reports the job as failed and frees the slot.

Forgejo jobs don't run on machines connected with this CLI yet.

## `kinhin-relay login`

```sh
kinhin-relay login
```

Signs this machine in without putting it online: the same browser sign-in as the
first `connect`, then it saves the token and exits. It's for a coding agent
setting up Kinhin Relay (see [docs/agent-install.md](../../docs/agent-install.md)),
which can't keep `connect` running after its session ends. Run `connect`
afterwards to take jobs.

If the machine is already signed in to that gateway, it says so and exits. A
token that's no longer valid is replaced. `--server`, `--name` and `--share` work as they do
for `connect`.

## `kinhin-relay whoami`

```sh
kinhin-relay whoami
```

Asks the gateway who the saved machine token belongs to and prints the machine,
the workspaces it's in, who enrolled it (name and email) and whether it's online now.

- Not signed in: says so and exits 1.
- Removed (or the token is no longer valid): says so and
  exits 1. The saved token is left alone; the next `connect` replaces it.
- Gateway unreachable: prints what's saved locally, marked unverified, and exits 0.
- `--json` prints the same as JSON (never the token). `--server <url>` or
  `KINHIN_RELAY_URL` only reports a sign-in for that gateway.

## `kinhin-relay init`

```sh
kinhin-relay init
```

Run inside a checkout, it routes the repo's GitHub Actions jobs through
Kinhin Relay: each chosen job gets a `relay-<job>` job in front of it (the
reusable workflow in [RabinApps/kinhin-relay-actions](https://github.com/RabinApps/kinhin-relay-actions)),
and its `runs-on` becomes the relay's answer. The job's old label becomes the
fallback when no machine is free. It only edits `.github/workflows/`, keeps
comments and formatting, and never commits.

It sorts every job into one of three groups:

- **Ready**: a plain GitHub-hosted (`ubuntu-*`, `macos-*`) or Blacksmith
  (`blacksmith-*`) label. A `macos-*` job only routes to macOS machines.
  Warnings flag what to check first: Blacksmith-only actions and, on a machine
  that doesn't run jobs in a VM, services or containers (need Docker) and
  Linux package installs on a Mac.
- **Already routed**: the job runs where a relay sends it.
- **Skipped, with the reason**: a matrix, a `runs-on` expression, list or
  group, a reusable workflow, a deploy job (`environment`, `write-all`
  permissions, secrets other than `GITHUB_TOKEN`, or `id-token: write` with a
  cloud sign-in action or a publish command), Windows, or an unknown label.
  `id-token: write` on its own, such as for a remote cache, is a warning.

A public repo is refused: machines never take public repos' jobs. Visibility is
checked with an anonymous GitHub API call, so it doesn't matter which account
`gh` or git is signed in as.

- `--plan` lists the jobs and changes nothing; `--plan --json` prints them as JSON.
- `--apply <jobs>` routes jobs without prompting. Name them by id (`test`),
  `file:id` (`ci.yml:test`) when an id is in several workflows, or `all` for
  every ready job. Add `--json` for a JSON result.
- `--auto` writes `auto` instead of the label for Linux x64 jobs, so their size
  is set on the dashboard's Router page. macOS and Arm jobs keep their labels.
- `--allow-deploy <jobs>` treats those jobs as ready even though they look like
  deploy jobs, with a warning, for when you're fine giving the machine their
  secrets and cloud access. Name them in `--apply` too.

## `kinhin-relay pause` and `kinhin-relay resume`

```sh
kinhin-relay pause
kinhin-relay resume
```

Pausing stops new jobs routing to this machine while it stays connected and
enrolled. A job it's already running finishes. `resume` lets jobs route here
again. You can do the same from the machine's ⋯ menu on the
Runners page, and a running `kinhin-relay connect` prints when that happens.
In the terminal running `kinhin-relay connect`, `p` does the same.
Both exit 1 when not signed in or when the token is no longer valid.

## Building

The CLI is written in Rust, and its version is `package.json`'s. It builds on
macOS too, for development, but only connects on Linux.

```sh
cargo test
cargo build --release   # target/release/kinhin-relay
cargo run -- --help     # or `nub run kinhin-relay --help` from the repo root
```

It speaks protocol 2 of the machine socket
(`packages/machine-protocol/src/contract/socket.ts`), and `src/protocol.rs` tests
the frames it sends and reads. `init` edits workflow files line by line rather than reprinting
them, so everything it doesn't add or change stays as written.
Releases are parked until after launch: the Release workflow
(`.github/workflows/publish-npm.yml`) does nothing, and the npm launcher in
`bin/` and `scripts/npm-packages.mjs` stay for when it comes back. Keep adding
Tegami entries for changes people will notice; see
[.tegami/README.md](../../.tegami/README.md).
