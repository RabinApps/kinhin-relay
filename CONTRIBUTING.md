# Contributing to Kinhin Pro

This guide covers how the repository is laid out, how to run it locally and the conventions for commits and pull requests.

## Repository layout

This is a nub workspace. The apps are deployed as Cloudflare Workers, except the CLI, which is published to npm.

| App                              | What it is                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| [`apps/api`](apps/api)           | The gateway: auth, workspaces, routing, the webhook queue consumer and the Durable Objects. |
| [`apps/web`](apps/web)           | The dashboard, a React SPA that reaches the API over a service binding.                     |
| [`apps/webhooks`](apps/webhooks) | Verifies GitHub webhook deliveries and queues them for the API.                             |
| [`apps/agents`](apps/agents)     | The MCP server agents connect to, read-only, at relay.kinhin.dev/mcp.                       |
| [`apps/cli`](apps/cli)           | The `kinhin-relay` CLI, in Rust, that connects a machine to a workspace.                    |
| [`apps/mac`](apps/mac)           | Kinhin Pro for Mac, a menu bar app that runs the CLI's `connect` for you.                   |
| [`apps/site`](apps/site)         | The public site at [relay.kinhin.dev](https://relay.kinhin.dev): landing page and docs.     |

| Package                                                  | What it is                                                             |
| -------------------------------------------------------- | ---------------------------------------------------------------------- |
| [`packages/access`](packages/access)                     | Cloudflare Access JWT checks and the gate for operator `/admin` views. |
| [`packages/activity`](packages/activity)                 | Activity log event schemas and feed types shared by the API and web.   |
| [`packages/brand`](packages/brand)                       | The product name, colors, fonts and logo.                              |
| [`packages/email`](packages/email)                       | Transactional email templates.                                         |
| [`packages/github-webhooks`](packages/github-webhooks)   | Webhook signature checks and the compact queue message format.         |
| [`packages/lint-runner`](packages/lint-runner)           | The lint container image and its protocol with the API.                |
| [`packages/machine-protocol`](packages/machine-protocol) | Messages between a connected machine and the gateway.                  |
| [`packages/runner-order`](packages/runner-order)         | The runner order schema, defaults and labels.                          |

Each app and package has its own README. Longer write-ups live in [`docs/`](docs): [Cloudflare Access](docs/cloudflare-access.md), the [GitHub App](docs/github-app.md) and the [pick runner](docs/architecture/pick-runner.md).

## Development

Use the Node.js version in `.nvmrc` (24.15.0) and nub (pinned by `packageManager` and `devEngines`). Then, from the repository root:

```sh
nub install
nub run check
```

`nub run check` runs everything CI runs:

- `nub run lint` runs Oxlint with the solzero rules.
- `nub run format` checks formatting with oxfmt; `nub run format:fix` formats.
- `nub run typecheck` checks types with tsrs (the native TypeScript 7 checker) without emitting JavaScript.
- `nub run test` runs the Vitest suite once; `nub run test:watch` reruns affected tests as files change.

Write code in TypeScript and put tests next to the code they cover, as `*.test.ts` or `*.test.mts`. `nub install` sets up a lefthook pre-push hook that runs the type check, Oxlint, and oxfmt before each push. In VS Code or Cursor, install the recommended Oxc extension to format on save.

The CLI (`apps/cli`) needs Rust (rustup); `cargo test` there runs its tests, and `nub run kinhin-relay` runs it.

To run the whole app locally, run `nub run dev`. It starts the dashboard, site, API, webhooks and MCP server with `alchemy dev` on http://localhost:3000, with local D1, queues, Durable Objects and Workflows, and it needs no Cloudflare account. Copy [`.env.example`](.env.example) to `.env` only to add optional values, such as your own GitHub App for signing in with GitHub. Without one, the login page offers **Sign in as local developer**, and `/device` signs you in that way by itself, so connecting a machine, such as Kinhin with `KINHIN_RELAY_URL=http://localhost:3000 kinhin start`, takes one click on **Approve**. The CLI reads `KINHIN_RELAY_URL` and `KINHIN_RELAY_HOME` from the shell (see [`apps/cli`](apps/cli)).

## Commits and pull requests

Commit messages and pull request titles use [Conventional Commits](https://www.conventionalcommits.org/), such as `feat(api): add runner order rules`. [AGENTS.md](AGENTS.md) has the full conventions, which apply to people and coding agents alike.
