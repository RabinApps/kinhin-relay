# Repository instructions

Read [PRODUCT.md](PRODUCT.md) before starting work in this repository. Use it to guide product and implementation decisions.

## Voice

These rules apply to anything people read: the site, the docs, dashboard labels, CLI output, emails, and MCP tool descriptions.

- Avoid mannered prose. That means no clipped two-fragment headlines ("Fallbacks first. No surprises."), no "X, not Y" or "No A, no B" cadences, no cute turns of phrase, and no repeated catchphrases. A headline says what the reader can do, and the body explains how it works in full sentences.
- Use active voice with a real subject, such as "you", "the job", "the dashboard", or "GitHub". Don't make the product name the subject of a body sentence ("Kinhin Relay runs…").
- Be clear before you are complete. Leave out caveats, edge cases, and internal detail that don't change what the reader does.

## Local development

[Alchemy](https://alchemy.run) defines every Cloudflare resource in `packages/infra/src/stack.ts`, and it is the only way the app runs or deploys; there are no `wrangler.jsonc` files. `nub run dev` runs the whole app with `alchemy dev` on http://localhost:3000 (dashboard, site, API, webhooks and MCP server, with local D1, queues, Durable Objects and Workflows). It needs no Cloudflare account or credentials, so contributors can run and test everything locally. Copy `.env.example` to `.env` only to add optional values, such as a GitHub App for signing in.

Change a binding, a queue, a cron or a Worker's settings in `stack.ts`, never in an app. Alchemy applies the D1 migrations in `apps/api/migrations` (create one with `nub run --filter @kinhin-relay/api db:generate`). This repository is the public source that forks and alchemy.new deploy from: never deploy from it, and never commit keys or live-deployment settings.

Use the [cf CLI](https://developers.cloudflare.com/cf/) for Cloudflare account and resource work: D1, R2, queues, Worker secrets, the Secrets Store, DNS, Access and anything else in the Cloudflare API. Find a command with `cf cli search "<task>"` and check it with `--dry-run` before running it, rather than translating a Wrangler command from memory. `cf` reads the account from `CLOUDFLARE_ACCOUNT_ID`, so load the repo's `.env` first.

Never run `cf dev`, `cf build` or `cf deploy` here: Alchemy owns the Workers and their bindings.

## Validation

- Before you hand work back, run `nub run check` from the repository root. It runs lint, knip, the format check, typecheck and the tests, the same checks CI runs.
- `nub run typecheck` runs `tsrs` on the root project and on each app and package. `nub run effect:diagnostics` reports Effect diagnostics and doesn't gate CI.
- The lefthook pre-push hook (`lefthook.yml`) runs typecheck, lint, and format before each push. Skip it once with `git push --no-verify` or `LEFTHOOK=0` only when you have a reason.
- `nub run knip` fails on exports and files nothing imports: delete them, or tag an export that is a deliberate API with `@public`.
- Don't add scripts, tests, or CI steps that only police the repository's own files, history, or config. Fix the real cause, or rely on the tool that already enforces it.

## Lint

- Format with oxfmt (`nub run format:fix`) and lint with Oxlint (`nub run lint`). `oxlint.config.ts` extends `recommended` from `oxlint-plugin-solzero` and keeps this repository's exceptions in its `overrides`.
- Lint has no warning level: fix a finding instead of turning its rule off, and give a scoped override a concrete reason. An unused disable directive fails lint.
- `nub run lint` also fails on import cycles: move what both modules need into a module of its own.
- Keep oxlint and oxfmt. Don't add eslint, prettier, biome, or dprint.

## Tests

- `nub run test` runs the Vitest suite. Test files share one module graph per Vitest worker (`vitest.config.ts`), so a test that changes module-level state, such as a cache or a stubbed global, must undo it. A file that calls `vi.mock` runs on its own graph instead.
- Every test runs locally. Don't add a dependency on a shared remote test resource, and never deploy, pay, or send external email from a test.

## Pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/) for every commit message and every pull request title. This applies to each commit you make, not only the squash-merge title, and to cloud agents as much as local ones.

- Write each on a single line in the form `type(scope): description`, such as `feat(api): log workflow jobs that ask for the kinhin-relay label` or `chore: scaffold nub workspace`.
- Use one of these types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, or `revert`.
- The scope is optional. When you use one, name the app or package, such as `api`, `web`, `webhooks`, `cli`, or `site`.
- Write the description in the imperative mood and in lowercase, with no trailing period.
- Mark a breaking change with `!` after the type or scope, such as `feat(api)!: …`.

Never commit screenshots or other PR images to the repository. Upload them with the Uploads MCP or CLI and attach them to the pull request as a comment. The exceptions are the dashboard screenshots the README and the site show, in `.github/readme/` and `apps/site/public/screenshots/`. `nub run screenshots` captures them from the dashboard's sample data, so refresh them with it rather than by hand.

## CI workflows

- This repository is public. Jobs run on GitHub-hosted runners (`ubuntu-latest`, and `macos-*` for the Mac app). Never use self-hosted runner labels here.
- Pull request workflows run on `opened`, `synchronize`, `reopened` and `ready_for_review`, and skip drafts. A newer push to a pull request cancels its older run.
- Use major tags for GitHub Actions, not commit SHAs or exact versions.
- Lint workflows with the actionlint binary from kjanat/actionlint, which CI runs. Don't use a Docker-based actionlint action.
- Required checks are job names.
- `deploy.yml` and `sync-upstream.yml` are for a private clone that runs a live service (docs/deploy-from-github.md). They stay off here: never set `KINHIN_RELAY_DEPLOY` or `KINHIN_RELAY_UPSTREAM` on this repository.

## Dependencies

- Renovate opens dependency pull requests from the shared `SolZeroAI/renovate-config` preset (`renovate.json`, `.github/workflows/renovate.yml`) and merges them when CI passes. Don't add `dependabot.yml`: Dependabot can't update `nub.lock`.
- Change one dependency at a time with `nub add` or `nub remove`, and keep unrelated `nub.lock` entries unchanged. Don't run `nub install --no-frozen-lockfile`.

## Release management

The `kinhin-relay` npm package (the Rust CLI in `apps/cli`, shipped as a launcher plus one binary package per platform) is released with [Tegami](https://github.com/fuma-nama/tegami) (`scripts/tegami.mts`). A PR that changes what the CLI does for people who install it adds a `.tegami/*.md` entry (`nub run tegami`) naming `"npm:kinhin-relay"`, with a heading over its text. A PR that changes the Mac app (`apps/mac`) names `"npm:@kinhin-relay/mac"`, which has its own version; those are the only two names an entry may use (`nub run tegami:lint`). Merging it makes the Release workflow open a `tegami/version-packages` PR, and merging that one publishes the CLI to npm (the Mac app ships with `nub run release:mac` (`apps/mac/scripts/release.sh` in a clean worktree), run on a Mac that holds the signing certificate; it publishes a GitHub release, the Homebrew cask and an appcast PR, so run it only on a maintainer's explicit go). Don't bump either `package.json` version by hand. See [.tegami/README.md](.tegami/README.md).

## Architecture

What machine clients (the CLI and Kinhin) call is a contract of its own in `packages/machine-protocol/src/contract`. When you change a route a machine calls, or what it answers, update the contract and run `nub run machine-contract`. See [docs/machine-contract.md](docs/machine-contract.md).

The API answers every failure with a code from `@kinhin-relay/errors`: `throw new AppError("CODE")` in a route, and add new codes to `packages/errors/src/codes.ts` rather than returning a string. See [packages/errors/README.md](packages/errors/README.md).

Ship unreleased user-facing work behind a Cloudflare Flagship flag, so it can merge and deploy before anyone sees it. Add the key to `FLAG_KEYS` in `packages/api-types/src/flags.ts`, guard the API with `requireFlag` or `isFlagOn` (`apps/api/src/flags.ts`) and the dashboard with `useFlag`, `<Flag>` or `requireFlagRoute` (`apps/web/src/lib/flags.tsx`). Don't create or change flags in Flagship unless a maintainer asks. See [docs/feature-flags.md](docs/feature-flags.md).

The product name, colors, fonts and logo come from `packages/brand`. People read "Kinhin Relay", or the name a deploy sets with `KINHIN_RELAY_PRODUCT_NAME`, so write `PRODUCT_NAME` in code rather than the name itself. Packages, commands, labels and URLs keep `kinhin-relay`. Use `accent` for the brand, primary actions, links and running jobs, `pass` for passed and online, `warn` for needs attention and `fail` for failed. See [packages/brand/README.md](packages/brand/README.md).

## Agent skills

The `security-audit` skill from [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) is a project default, listed under `skills` in `package.json` and pinned in `skills-lock.json`. Load it for a security audit, a vulnerability review, or a pen test. The canonical copy lives in `.agents/skills`, which Codex, Cursor, and Grok read directly; Claude Code reads it through the `.claude/skills/security-audit` symlink. Don't edit the vendored files by hand, since oxfmt and Oxlint skip them to keep them byte-identical to the lock. Update with `npx skills update`.

The skills in `skills/` are for people who use Kinhin Relay, not for working on this repo; they install with `npx skills add RabinApps/kinhin-relay`. When you change a CLI command or flag, the relay version, or the MCP tools, update the matching skill in the same PR, then run `nub run plugin-skills:sync` to copy it into the Claude Code and Codex plugin in `plugins/claude/kinhin-relay` ([docs/agent-plugin.md](docs/agent-plugin.md)). `packages/providers/src/relay.test.ts` (relay version, kept in `relay.json`, which the CLI reads too) and `apps/agents/src/skill.test.ts` (MCP tools) catch the most likely drift.

## Security and observability

Dashboard preview URLs and the operator `/admin/*` views sit behind Cloudflare Access. To reach them, send the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers from `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. `GET /admin/access` confirms the token works. See [docs/cloudflare-access.md](docs/cloudflare-access.md).

- Never commit keys, tokens, or live-deployment settings. This repository is the public source that forks and alchemy.new deploy from.
- Never log bearer tokens, authorization headers, cookies, or secret values.
