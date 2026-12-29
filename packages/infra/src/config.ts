import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

/**
 * Deploy-time settings. The hosted stages and a self-host deploy read the same names, from the
 * shell, an env file passed to `alchemy deploy --env-file`, or the alchemy.new deploy form
 * (alchemy.new.jsonc lists them). `.env.example` lists them for `alchemy dev`.
 *
 * The GitHub App's settings default to empty. `alchemy dev` runs without an App, and a deploy
 * without one creates it from the dashboard's first-run page (apps/api/src/routes/setup.ts).
 */
const text = (name: string) => Config.String(name).pipe(Config.withDefault(""));
const secret = (name: string) => Config.Redacted(name).pipe(Config.withDefault(Redacted.make("")));
const optionalText = (name: string) => Config.option(Config.String(name));
const optionalSecret = (name: string) => Config.option(Config.Redacted(name));

export const deployConfig = Effect.gen(function* () {
  // A custom domain, such as relay.example.com, that serves the site, dashboard and API by path.
  // Without one, every Worker serves on workers.dev.
  const domain = yield* optionalText("KINHIN_RELAY_DOMAIN");

  // The dashboard's origin, for OAuth callbacks and links in email. A workers.dev deploy sets it
  // after the first deploy prints the dashboard URL; `alchemy dev` uses the local one.
  const dashboardUrl = yield* Option.match(domain, {
    onSome: (host) => Effect.succeed(`https://${host}`),
    onNone: () => text("KINHIN_RELAY_DASHBOARD_URL"),
  });

  return {
    domain,
    dashboardUrl,
    // The product name the dashboard, emails, site and docs show (packages/brand), written into
    // the code at build time. Empty means "Kinhin Relay".
    productName: yield* text("KINHIN_RELAY_PRODUCT_NAME"),
    githubAppId: yield* text("GITHUB_APP_ID"),
    githubAppSlug: yield* text("GITHUB_APP_SLUG"),
    githubAppClientId: yield* text("GITHUB_APP_CLIENT_ID"),
    githubAppClientSecret: yield* secret("GITHUB_APP_CLIENT_SECRET"),
    githubAppPrivateKey: yield* secret("GITHUB_APP_PRIVATE_KEY"),
    githubWebhookSecret: yield* secret("GITHUB_WEBHOOK_SECRET"),
    betterAuthSecret: yield* secret("BETTER_AUTH_SECRET"),
    // The optional Checks App (lint and PR checks) and Spend App (GitHub billing reads).
    githubChecksAppId: yield* text("GITHUB_CHECKS_APP_ID"),
    githubChecksAppPrivateKey: yield* secret("GITHUB_CHECKS_APP_PRIVATE_KEY"),
    githubCheckWebhookSecret: yield* secret("GITHUB_CHECK_WEBHOOK_SECRET"),
    githubSpendAppId: yield* text("GITHUB_SPEND_APP_ID"),
    githubSpendAppPrivateKey: yield* secret("GITHUB_SPEND_APP_PRIVATE_KEY"),
    githubSpendWebhookSecret: yield* secret("GITHUB_SPEND_WEBHOOK_SECRET"),
    // Encrypts the provider tokens a workspace saves.
    providerTokenKey: yield* secret("PROVIDER_TOKEN_KEY"),
    // Hosted-provider sign-ins that use OAuth.
    boatOauthClientId: yield* optionalText("BOAT_OAUTH_CLIENT_ID"),
    boatOauthClientSecret: yield* optionalSecret("BOAT_OAUTH_CLIENT_SECRET"),
    groundboxOauthClientId: yield* optionalText("GROUNDBOX_OAUTH_CLIENT_ID"),
    // Billing is for the hosted offering. A self-host deploy leaves both unset.
    stripeSecretKey: yield* optionalSecret("STRIPE_SECRET_KEY"),
    stripeWebhookSecret: yield* optionalSecret("STRIPE_WEBHOOK_SECRET"),
    // Email sending: the sender address, on a domain with Cloudflare Email Sending. Without it the
    // API sends no email.
    emailFrom: yield* optionalText("EMAIL_FROM"),
    feedbackEmail: yield* optionalText("FEEDBACK_EMAIL"),
    // Cloudflare Access in front of the operator /admin views and preview URLs.
    accessTeamDomain: yield* optionalText("ACCESS_TEAM_DOMAIN"),
    accessAud: yield* optionalText("ACCESS_AUD"),
    // The companion site people sign in to through this Relay, such as https://pro.kinhin.dev
    // (docs/site-sign-in.md). Without it, site sign-in is off.
    proUrl: yield* optionalText("KINHIN_PRO_URL"),
    // Product analytics and campaign email for the hosted offering.
    posthogToken: yield* optionalText("POSTHOG_TOKEN"),
    loopsApiKey: yield* optionalSecret("LOOPS_API_KEY"),
    // Runs the optional container features (the container runner and lint),
    // which need Docker to build their images. Off in `alchemy dev` unless set.
    containers: yield* Config.Boolean("KINHIN_RELAY_CONTAINERS").pipe(Config.withDefault(false)),
    // Lets workspaces connect a Gitea, Forgejo or GitLab server on a private address or over http,
    // for a Relay that runs on its forge's network. Off, so a workspace can't point Relay at the
    // network it runs in.
    privateForges: yield* Config.Boolean("KINHIN_RELAY_PRIVATE_FORGES").pipe(
      Config.withDefault(false),
    ),
    // R2 credentials with write access, for the job archive Pipelines. Without them no archive is
    // kept.
    archiveCredentials: Option.all({
      accessKeyId: yield* optionalSecret("KINHIN_RELAY_ARCHIVE_R2_ACCESS_KEY_ID"),
      secretAccessKey: yield* optionalSecret("KINHIN_RELAY_ARCHIVE_R2_SECRET_ACCESS_KEY"),
    }),
  };
}).pipe(Effect.orDie);

export type DeployConfig = Effect.Success<typeof deployConfig>;
