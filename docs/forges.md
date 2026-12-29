# Gitea, Forgejo and GitLab

> This isn't released yet. The pages and routes below exist only for people and workspaces that have
> the `forges` flag on ([feature flags](feature-flags.md)), and parts of it are still being built.

Kinhin Relay can route jobs from a Gitea, Forgejo or GitLab server to your own machines, beside the
GitHub organization a workspace may already have. An owner or admin connects the server in
**Settings › Git servers** with an access token. Members can see the connections but not change them.

You need Gitea 28, Forgejo 15 or GitLab 17.6, or a newer version. The server must be reachable from the
internet over https.

## Which machines take the jobs

Only machines that belong to the workspace's owners and admins take these jobs, and only once their
sharing is set to **Any job**: the server's logins aren't linked to people here, so a machine that
only takes its owner's jobs can't tell whose job it is. The machine must run Linux and a version of
the CLI that knows these servers. Forgejo jobs don't run on machines yet; they go to the `fallback`
label. Jobs of public
repositories never run on machines, because anyone could run code on one through a pull request.

## Connect a server

1. Open **Settings › Git servers** and choose **Connect a server**.
2. Choose Gitea, Forgejo or GitLab, and enter the server's address. GitLab starts with
   `https://gitlab.com`.
3. Choose what to connect: one repository, an organization (a group on GitLab), or the whole
   server (Gitea and Forgejo only).
4. Paste an access token with the permissions below.

The token is checked before anything is saved. Then a webhook is added to the server, so it can say
when jobs start. If the webhook can't be added, nothing is saved and the dialog says why.

### Gitea and Forgejo tokens

Go to **Settings › Applications** on the server and generate a token. Under **Repository and
Organization Access**, choose **All**, since a token for public repositories only can't reach private
ones.

| What you connect | Whose token                | Permissions                                                  |
| ---------------- | -------------------------- | ------------------------------------------------------------ |
| One repository   | An admin of the repository | `repository`: Read and Write                                 |
| An organization  | An owner                   | `repository`: Read and Write, `organization`: Read and Write |
| The whole server | A site administrator       | `repository`: Read and Write, `admin`: Read and Write        |

### GitLab tokens

Go to **Edit profile › Access › Personal access tokens** and generate a legacy token with the `api`
scope. By default it expires after at most a year, so replace it before then.

| What you connect | Whose token             | Scopes |
| ---------------- | ----------------------- | ------ |
| One project      | An owner of the project | `api`  |
| A group          | An owner of the group   | `api`  |

Group webhooks need GitLab Premium or Ultimate. On the Free plan, connect each project.

## Set up a repository

On Gitea and Forgejo, add a `relay` job to the workflow and point your own job's `runs-on` at it:

```yaml
jobs:
  relay:
    runs-on: kinhin-relay
    outputs:
      runner: ${{ steps.relay.outputs.runner }}
    steps:
      - id: relay
        uses: https://github.com/RabinApps/kinhin-relay-actions@v1
        with:
          machine: self-hosted
          fallback: ubuntu-latest
  test:
    needs: relay
    runs-on: ${{ needs.relay.outputs.runner }}
    steps:
      # Your job's own steps stay as they are.
```

`fallback` is the label the job runs on when no machine is free.

On GitLab, a job's runner is picked before an earlier job can answer, so your own jobs move to a file
of their own that starts once the relay job has. In `.gitlab-ci.yml`:

```yaml
workflow:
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
```

In `.gitlab/relay/test.yml`:

```yaml
workflow:
  rules:
    - when: always

# Your own jobs go here, each with this tag.
unit:
  tags: [$RUNNER]
  script: echo "Your job's own script"
```

`KINHIN_FALLBACK` is the tag your jobs use when no machine is free. The `workflow` rules in the
second file are needed for merge requests.

## Look after a connection

- **Check again** tests the token, reads the server's version, and adds the webhook if it's missing.
- **Replace token** saves a new token once it passes the same check. The old one stays in use until
  then.
- **Disconnect** removes the webhook and forgets the token. If the server doesn't answer, the
  connection still goes, and the page tells you which webhook to delete by hand. Past jobs stay in
  History until they reach the usual retention. Take the relay job out of the workflows first, or
  their jobs keep waiting.

Connecting, replacing a token and disconnecting each show in Activity.

## What works only on GitHub

- Self-hosted runners you already registered with the server
- Hosted runner providers, such as Blacksmith and Depot
- Checks that need no runner, such as lint and pull request titles
- Automatic retries
- Provider evaluations
- Job steps and failure logs in the dashboard

## Private servers

A Relay you host yourself can connect a server on a private address, or over http, when you set
`KINHIN_RELAY_PRIVATE_FORGES=true` where you deploy it or in `.env`. Leave it off unless you trust
everyone who can connect a server, because it lets them point Relay at the network it runs in. It
only lifts the check on the address: the Worker still has to be able to reach the server, as it can
under `nub run dev`, and the server has to be able to reach the dashboard's address for its webhooks.

Before each round of calls, Relay also looks the server's name up through Cloudflare's DNS and refuses
one that points at a private address. The call itself looks the name up again, so a name that changes
in between isn't caught.

## For contributors

The connections live in `forge_connection` (`apps/api/src/db/schema.ts`), and
`apps/api/src/forges/connections.ts` opens one for the code that calls its server. The access token
and the webhook secret are encrypted with `PROVIDER_TOKEN_KEY` and bound to the connection's id. The
CI files the dashboard shows are in `apps/web/src/lib/forge-ci.ts`.

To connect a server under `nub run dev`, set `PROVIDER_TOKEN_KEY` (`openssl rand -base64 32`) and
`KINHIN_RELAY_PRIVATE_FORGES=true` in `.env`. Connecting answers `TOKEN_STORAGE_UNAVAILABLE` without the
key.
