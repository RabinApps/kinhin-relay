# Deploy from GitHub

The public repository never deploys. To run a live Kinhin Relay from GitHub Actions, make a private
clone of it and keep the clone identical to upstream. Two workflows, both off by default, do the
rest:

| Workflow                              | Turned on by                                              | What it does                                                                                    |
| ------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `.github/workflows/sync-upstream.yml` | `KINHIN_RELAY_UPSTREAM`, such as `RabinApps/kinhin-relay` | Every 30 minutes, fast-forwards the clone's master to upstream master                           |
| `.github/workflows/deploy.yml`        | `KINHIN_RELAY_DEPLOY` set to `true`                       | After CI passes on master, runs `nub run infra:deploy` for stage `prod` with the settings below |

So every upstream change reaches your clone within half an hour, runs CI there, and deploys. Renovate
stays off in a clone that syncs, because the dependency updates arrive from upstream.

Keep the clone free of commits of its own. When your deploy needs different behavior, change
upstream and make it a setting, such as an environment variable in `packages/infra/src/config.ts` or
a flag, then set it on the clone. A clone with its own commits can't fast-forward, and Sync upstream
fails until you move the change upstream and reset the clone's master.

## Setting up a clone

1. Create a private repository and push upstream's master to it as `master`, its default branch.
2. Set the repository variables `KINHIN_RELAY_UPSTREAM` and `KINHIN_RELAY_DEPLOY`, and the
   `SYNC_TOKEN` secret.
3. Add the settings below. The deploy stops before changing anything while a required value is
   missing, and each optional feature stays off until its value is set.
4. Run **Deploy** from the Actions tab, or wait for the next upstream change.

## Settings

Set these under Settings → Secrets and variables → Actions, on the repository or on its
`production` environment, which the deploy job uses. GitHub refuses names that start with `GITHUB_`,
so the GitHub App settings take a `RELAY_` prefix, and the deploy passes each one to the stack under
its name without the prefix.

### Sync and deploy

| Name                    | Kind     | What it is for                                                                          | Where to get it                                                                                                  |
| ----------------------- | -------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `KINHIN_RELAY_UPSTREAM` | variable | The repository to follow                                                                | `RabinApps/kinhin-relay`                                                                                         |
| `KINHIN_RELAY_DEPLOY`   | variable | Turns on Deploy                                                                         | `true`                                                                                                           |
| `SYNC_TOKEN`            | secret   | Lets **Sync upstream** push upstream commits to master, which can change workflow files | A fine-grained personal access token for this repository only, with Contents and Workflows set to Read and write |

### Required

The GitHub App settings are optional when you let the dashboard create the App on its first run. Set them to use an App you already have.

| Name                             | Kind     | What it is for                                                                                                       | Where to get it                                                                                                        |
| -------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_ACCOUNT_ID`          | variable | The Cloudflare account the service runs in                                                                           | Cloudflare dashboard, account home, Account ID                                                                         |
| `CLOUDFLARE_API_TOKEN`           | secret   | Lets Alchemy create and update the Workers, D1, queues, R2 and the rest                                              | `nub run --filter @kinhin-relay/infra alchemy provider cloudflare token --account-id <id>` makes a deploy-scoped token |
| `KINHIN_RELAY_DOMAIN`            | variable | The host for the whole service, such as `relay.example.com`                                                          | Its zone must be on that Cloudflare account                                                                            |
| `RELAY_GITHUB_APP_ID`            | variable | Your GitHub App                                                                                                      | The App's settings page, App ID                                                                                        |
| `RELAY_GITHUB_APP_SLUG`          | variable | The App's slug, for install links                                                                                    | The App's URL                                                                                                          |
| `RELAY_GITHUB_APP_CLIENT_ID`     | variable | Dashboard sign-in with GitHub                                                                                        | The App's settings page, Client ID                                                                                     |
| `RELAY_GITHUB_APP_CLIENT_SECRET` | secret   | Dashboard sign-in with GitHub                                                                                        | The App's settings page, Generate a new client secret                                                                  |
| `RELAY_GITHUB_APP_PRIVATE_KEY`   | secret   | Installation tokens and runner registration                                                                          | Generate a private key, then `openssl pkcs8 -topk8 -nocrypt -in <key>.pem` (paste the whole PKCS#8 output)             |
| `RELAY_GITHUB_WEBHOOK_SECRET`    | secret   | Verifies the App's webhooks at `/api/webhooks/github`                                                                | `openssl rand -hex 32`, and paste the same value into the App's webhook secret                                         |
| `BETTER_AUTH_SECRET`             | secret   | Signs dashboard sessions. Changing it signs everyone out                                                             | `openssl rand -hex 32`                                                                                                 |
| `PROVIDER_TOKEN_KEY`             | secret   | Encrypts the provider API keys people paste into the dashboard, such as Blacksmith's. Without it they can't save one | `openssl rand -base64 32`. Never change it once keys are saved                                                         |

### The Spend App

Optional. It reads org billing on its own rate limit. Its webhook URL is
`https://<KINHIN_RELAY_DOMAIN>/api/webhooks/github-spend`, and it needs no events.

| Name                                 | Kind     | Where to get it                            |
| ------------------------------------ | -------- | ------------------------------------------ |
| `RELAY_GITHUB_SPEND_APP_ID`          | variable | The Spend App's settings page, App ID      |
| `RELAY_GITHUB_SPEND_APP_PRIVATE_KEY` | secret   | Its private key, converted to PKCS#8       |
| `RELAY_GITHUB_SPEND_WEBHOOK_SECRET`  | secret   | `openssl rand -hex 32`, set on the App too |

### Optional features

Each stays off until you set it.

| Name                                                                                                     | Kind                       | What it turns on                                                                                      |
| -------------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                                                             | secrets                    | Billing. See `docs/stripe.md`                                                                         |
| `EMAIL_FROM`                                                                                             | variable                   | Sending email, from an address on a domain with Cloudflare Email Sending, such as `relay@example.com` |
| `KINHIN_RELAY_PRODUCT_NAME`                                                                              | variable                   | The product name the dashboard, site and email show, in place of Kinhin Relay                         |
| `KINHIN_PRO_URL`                                                                                         | variable                   | Signing in to a companion site, at the address you set. See `docs/site-sign-in.md`                    |
| `FEEDBACK_EMAIL`                                                                                         | variable                   | Where dashboard feedback goes                                                                         |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`                                                                       | variables                  | Cloudflare Access in front of `/admin` and preview URLs. See `docs/cloudflare-access.md`              |
| `POSTHOG_TOKEN`                                                                                          | variable                   | Product analytics (the PostHog project key)                                                           |
| `LOOPS_API_KEY`                                                                                          | secret                     | Campaign email through Loops                                                                          |
| `BOAT_OAUTH_CLIENT_ID`, `BOAT_OAUTH_CLIENT_SECRET`, `GROUNDBOX_OAUTH_CLIENT_ID`                          | variable, secret, variable | Signing in to those hosted runner providers with OAuth                                                |
| `KINHIN_RELAY_CONTAINERS`                                                                                | variable                   | `true` builds and runs the container runner and lint (Docker on the runner builds the images)         |
| `KINHIN_RELAY_ARCHIVE_R2_ACCESS_KEY_ID`, `KINHIN_RELAY_ARCHIVE_R2_SECRET_ACCESS_KEY`                     | secrets                    | The job and run archive (Pipelines into R2), from an R2 API token with write access                   |
| `RELAY_GITHUB_CHECKS_APP_ID`, `RELAY_GITHUB_CHECKS_APP_PRIVATE_KEY`, `RELAY_GITHUB_CHECK_WEBHOOK_SECRET` | variable, secrets          | The Checks App for lint and PR checks                                                                 |
