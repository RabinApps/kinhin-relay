import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { ALCHEMY_DEV, makeRandom, Stage } from "alchemy";
import * as Output from "alchemy/Output";
import { Self } from "alchemy/Self";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { type DeployConfig, deployConfig } from "./config.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const app = (path: string) => resolve(REPO_ROOT, path);

const COMPATIBILITY = { date: "2026-11-02", flags: ["nodejs_compat"] };

const OBSERVABILITY = {
  enabled: true,
  logs: { enabled: true, invocationLogs: true },
  traces: { enabled: true },
};

/** Every queue and its consumer settings. */
const QUEUES = {
  WEBHOOK_QUEUE: { name: "github-webhooks", batchSize: 10, maxRetries: 6, dlq: true },
  INSTALLATION_TASKS: { name: "installation-tasks", batchSize: 10, maxRetries: 5, dlq: false },
  TELEMETRY_QUEUE: { name: "telemetry", batchSize: 100, maxRetries: 8, dlq: false },
  JOB_LOG_QUEUE: { name: "job-logs", batchSize: 4, maxRetries: 2, dlq: false },
  OPERATOR_PINGS: { name: "operator-pings", batchSize: 10, maxRetries: 6, dlq: false },
} as const;

/** The Durable Object classes apps/api exports, by binding name. */
const DURABLE_OBJECTS = {
  PICK_RUNNER: "PickRunner",
  ROUTER: "Router",
  MACHINE_LINK: "MachineLink",
  STRANDED_JOB: "StrandedJob",
  PROVIDER_TAKEOVER: "ProviderTakeover",
  CONTAINER_RUNNER: "ContainerRunner",
  LINT_RUNNER: "LintRunner",
} as const;

/** The Durable Object classes that run a container, and the Dockerfile each one builds. */
const CONTAINERS = [
  { className: "ContainerRunner", id: "container-runner", context: "apps/api/container" },
  { className: "LintRunner", id: "lint-runner", context: "packages/lint-runner" },
] as const;

/** A Worker's env entry for a value that may be unset: the entry, or nothing. */
const present = <A, B>(name: string, value: Option.Option<A>, as: (value: A) => B) =>
  Option.match(value, { onNone: () => ({}), onSome: (found) => ({ [name]: as(found) }) });

const same = <A>(value: A) => value;

/**
 * A machine secret that a deploy leaves empty gets a random 32-byte value. Alchemy keeps it in
 * state, so later deploys keep the same one. `encode` turns the hex text into the form the app reads.
 */
const generated = (
  id: string,
  value: Redacted.Redacted<string>,
  encode: (hex: string) => string = same,
) =>
  Match.value(Redacted.value(value) === "").pipe(
    Match.when(false, () => Effect.succeed(Output.asOutput(value))),
    Match.orElse(() =>
      Effect.map(makeRandom(id, { bytes: 32 }), (random) =>
        random.pipe(Output.map((text) => Redacted.make(encode(Redacted.value(text))))),
      ),
    ),
  );

const hexToBase64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");

/** Secrets the API and webhooks Workers read from the Secrets Store. */
const storeSecrets = (config: DeployConfig, dev: boolean) =>
  Effect.gen(function* () {
    const store = yield* Cloudflare.SecretsStore.Store("secrets");

    const secret = (
      name: string,
      value: Redacted.Redacted<string> | Output.Output<Redacted.Redacted<string>>,
    ) => Cloudflare.SecretsStore.Secret(name, { store, name, value });

    // Every secret is bound, empty when unset, so the Workers read an empty value rather than a
    // missing binding.
    return yield* Effect.all(
      {
        GITHUB_APP_PRIVATE_KEY: secret("GITHUB_APP_PRIVATE_KEY", config.githubAppPrivateKey),
        // An App created on the dashboard's first-run page is set to this secret
        // (apps/api/src/routes/setup.ts), so a deploy without one generates it.
        GITHUB_WEBHOOK_SECRET: Effect.flatMap(
          Match.value(dev).pipe(
            Match.when(true, () => Effect.succeed(Output.asOutput(config.githubWebhookSecret))),
            Match.orElse(() => generated("github-webhook-secret", config.githubWebhookSecret)),
          ),
          (value) => secret("GITHUB_WEBHOOK_SECRET", value),
        ),
        GITHUB_CHECKS_APP_PRIVATE_KEY: secret(
          "GITHUB_CHECKS_APP_PRIVATE_KEY",
          config.githubChecksAppPrivateKey,
        ),
        GITHUB_CHECK_WEBHOOK_SECRET: secret(
          "GITHUB_CHECK_WEBHOOK_SECRET",
          config.githubCheckWebhookSecret,
        ),
        GITHUB_SPEND_APP_PRIVATE_KEY: secret(
          "GITHUB_SPEND_APP_PRIVATE_KEY",
          config.githubSpendAppPrivateKey,
        ),
        GITHUB_SPEND_WEBHOOK_SECRET: secret(
          "GITHUB_SPEND_WEBHOOK_SECRET",
          config.githubSpendWebhookSecret,
        ),
        // AES-256-GCM key, 32 bytes in base64 (apps/api/src/providers/connections/provider-tokens.ts).
        PROVIDER_TOKEN_KEY: Effect.flatMap(
          Match.value(dev).pipe(
            Match.when(true, () => Effect.succeed(Output.asOutput(config.providerTokenKey))),
            Match.orElse(() =>
              generated("provider-token-key", config.providerTokenKey, hexToBase64),
            ),
          ),
          (value) => secret("PROVIDER_TOKEN_KEY", value),
        ),
        BOAT_OAUTH_CLIENT_SECRET: secret(
          "BOAT_OAUTH_CLIENT_SECRET",
          Option.getOrElse(config.boatOauthClientSecret, () => Redacted.make("")),
        ),
        STRIPE_SECRET_KEY: secret(
          "STRIPE_SECRET_KEY",
          Option.getOrElse(config.stripeSecretKey, () => Redacted.make("")),
        ),
        STRIPE_WEBHOOK_SECRET: secret(
          "STRIPE_WEBHOOK_SECRET",
          Option.getOrElse(config.stripeWebhookSecret, () => Redacted.make("")),
        ),
      },
      { concurrency: "unbounded" },
    );
  });

/**
 * The archive of finished jobs and runs (CI_JOBS_ARCHIVE, CI_RUNS_ARCHIVE): a Pipelines stream per
 * kind, written as JSON to an R2 bucket. Only with R2 credentials for the sink to write with.
 */
const archive = (prefix: string, config: DeployConfig) =>
  Option.match(config.archiveCredentials, {
    onNone: () => Effect.succeed({}),
    onSome: (credentials) =>
      Effect.gen(function* () {
        const bucket = yield* Cloudflare.R2.Bucket("ci-archive", { name: `${prefix}-ci-archive` });

        const stream = (kind: "jobs" | "runs") =>
          Effect.gen(function* () {
            const source = yield* Cloudflare.Basin.Stream(`ci-${kind}`, {});

            const sink = yield* Cloudflare.Basin.Sink(`ci-${kind}-sink`, {
              type: "r2",
              config: { bucket, path: kind, credentials },
            });

            yield* Cloudflare.Basin.Pipeline(`ci-${kind}-pipeline`, {
              sql: Output.interpolate`INSERT INTO ${sink.name} SELECT * FROM ${source.name}`,
            });

            return source;
          });

        return { CI_JOBS_ARCHIVE: yield* stream("jobs"), CI_RUNS_ARCHIVE: yield* stream("runs") };
      }),
  });

/** Builds a container's image and attaches it to its Durable Object class on the API Worker. */
const bindContainer = (
  api: Cloudflare.Worker,
  prefix: string,
  container: (typeof CONTAINERS)[number],
): Effect.Effect<void> =>
  // SAFETY: Self and DurableObjectScope below provide the Worker and Durable Object that bind
  // reads (as in SolZeroAI/platform's API stack); their tags' types don't match the services the
  // bind names, so the requirements don't narrow on their own.
  (bound(api, prefix, container) as Effect.Effect<unknown>).pipe(Effect.asVoid);

const bound = (api: Cloudflare.Worker, prefix: string, container: (typeof CONTAINERS)[number]) =>
  Cloudflare.ContainerPlatform(container.id, {
    context: app(container.context),
    dockerfile: app(`${container.context}/Dockerfile`),
    instanceType: "standard",
    name: `${prefix}-${container.id}`,
  }).pipe(
    Effect.flatMap((application) =>
      Cloudflare.ContainerPlatform.bind(application).pipe(
        Effect.provideService(Self(Cloudflare.WorkerTypeId), api),
        Effect.provideService(
          Cloudflare.DurableObjectScope,
          durableObjectOf(api, container.id, container.className),
        ),
      ),
    ),
  );

// The API Worker's namespace for a class, as ContainerPlatform.bind reads it.
function durableObjectOf(api: Cloudflare.Worker, logicalId: string, className: string) {
  const namespace = {
    Type: "Cloudflare.DurableObject",
    LogicalId: logicalId,
    kind: "Cloudflare.DurableObject",
    name: className,
    namespaceId: api.durableObjectNamespaces.pipe(
      Output.map((namespaces) => namespaces[className]),
    ),
  };

  // SAFETY: ContainerPlatform.bind reads only Type, LogicalId, kind, name and namespaceId from the
  // namespace, which this literal has (as in SolZeroAI/platform's API stack).
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- Cloudflare.DurableObject is an Alchemy resource type this literal can't satisfy, and the resource isn't Schema-decodable.
  return namespace as unknown as Cloudflare.DurableObject;
}

// Sessions need a secret. `alchemy dev` signs local ones with a fixed value when none is set, and a
// deploy generates one that later deploys keep.
function authSecret(config: DeployConfig, dev: boolean) {
  return Match.value({ dev, empty: Redacted.value(config.betterAuthSecret) === "" }).pipe(
    Match.when({ dev: true, empty: true }, () =>
      Effect.succeed(Output.asOutput(Redacted.make("kinhin-relay-local-dev-only-secret"))),
    ),
    Match.orElse(() => generated("better-auth-secret", config.betterAuthSecret)),
  );
}

// `alchemy dev` serves everything on http://localhost:3000, which Better Auth needs as its origin.
function dashboardOrigin(config: DeployConfig, dev: boolean) {
  return Match.value({ dev, empty: config.dashboardUrl === "" }).pipe(
    Match.when({ dev: true, empty: true }, () => "http://localhost:3000"),
    Match.orElse(() => config.dashboardUrl),
  );
}

// One-click sign-in as a local developer (apps/api/src/auth/local-sign-in.ts). Only `alchemy dev`
// turns it on.
function localSignIn(dev: boolean): { LOCAL_SIGN_IN?: string } {
  return Match.value(dev).pipe(
    Match.when(true, () => ({ LOCAL_SIGN_IN: "true" })),
    Match.orElse(() => ({})),
  );
}

// `alchemy dev` serves the dashboard, and so the whole app, on port 3000.
function devServer(dev: boolean): Partial<Pick<Cloudflare.Website.ViteProps, "dev">> {
  return Match.value(dev).pipe(
    Match.when(true, () => ({ dev: { port: 3000, strictPort: true } })),
    Match.orElse(() => ({})),
  );
}

/**
 * Where the front door serves: on workers.dev without a domain, on the domain as a Worker custom
 * domain when its zone is in this account, or through Cloudflare for SaaS (customHostname) when
 * KINHIN_RELAY_SAAS_ZONE_ID and KINHIN_RELAY_SAAS_ORIGIN are set.
 */
const hosting = (config: DeployConfig) =>
  Option.match(config.domain, {
    onNone: () => Effect.succeed({ workersDev: true }),
    onSome: (host) =>
      Option.match(config.saas, {
        onNone: () => Effect.succeed({ domain: host, workersDev: false }),
        onSome: ({ zoneId }) =>
          Effect.succeed({ routes: [{ pattern: `${host}/*`, zoneId }], workersDev: false }),
      }),
  });

/**
 * The Cloudflare for SaaS setup for a domain whose DNS lives outside this account: an originless
 * proxied record as the zone's fallback origin, and the domain as a custom hostname on the zone.
 * Cloudflare validates the hostname and issues its certificate over HTTP once the domain's CNAME to
 * the origin is in place. The deploy prints the CNAME and the optional ownership TXT record.
 */
const customHostname = (config: DeployConfig) =>
  Option.match(Option.all({ host: config.domain, saas: config.saas }), {
    onNone: () => Effect.succeed({}),
    onSome: ({ host, saas }) =>
      Effect.gen(function* () {
        const origin = yield* Cloudflare.DNS.Record("saas-origin", {
          zoneId: saas.zoneId,
          name: saas.origin,
          type: "AAAA",
          content: "100::",
          proxied: true,
        });

        yield* Cloudflare.CustomHostname.FallbackOrigin("saas-fallback-origin", {
          zoneId: saas.zoneId,
          origin: origin.name,
        });

        const hostname = yield* Cloudflare.CustomHostname.CustomHostname("saas-hostname", {
          zoneId: saas.zoneId,
          hostname: host,
          ssl: { method: "http" },
        });

        return {
          cname: { name: host, target: saas.origin },
          ownershipTxt: hostname.ownershipVerification,
          hostnameStatus: hostname.status,
          certificateStatus: hostname.sslStatus,
        };
      }),
  });

export const kinhinRelay = Effect.gen(function* () {
  const stage = yield* Stage;
  const config = yield* deployConfig;
  const dev = yield* ALCHEMY_DEV.pipe(Effect.orDie);
  const prefix = `kinhin-relay-${stage}`;
  const dashboardUrl = dashboardOrigin(config, dev);

  const db = yield* Cloudflare.D1.Database("db", {
    name: prefix,
    migrations: app("apps/api/migrations"),
  });

  const deadLetters = yield* Cloudflare.R2.Bucket("webhook-dead-letters", {
    name: `${prefix}-webhook-dead-letters`,
  });

  const queues = yield* Effect.all(
    Object.fromEntries(
      Object.entries(QUEUES).map(([binding, queue]) => [
        binding,
        Cloudflare.Queues.Queue(queue.name, { name: `${prefix}-${queue.name}` }),
      ]),
    ),
    { concurrency: "unbounded" },
  );

  const webhookDlq = yield* Cloudflare.Queues.Queue("github-webhooks-dlq", {
    name: `${prefix}-github-webhooks-dlq`,
  });

  const flags = yield* Cloudflare.Flagship.App("flags", { name: prefix });
  const secrets = yield* storeSecrets(config, dev);
  const archives = yield* archive(prefix, config);

  const durableObjects = Object.fromEntries(
    Object.entries(DURABLE_OBJECTS).map(([binding, className]) => [
      binding,
      Cloudflare.DurableObject(binding, { className }),
    ]),
  );

  const email = Option.match(config.emailFrom, {
    onNone: () => Effect.succeed({}),
    onSome: (from) =>
      Effect.map(
        Cloudflare.Email.SendEmail("EMAIL", { allowedSenderAddresses: [from] }),
        (binding) => ({ EMAIL: binding, EMAIL_FROM: from }),
      ),
  });

  const webhooks = yield* Cloudflare.Worker("webhooks", {
    name: `${prefix}-webhooks`,
    main: app("apps/webhooks/src/index.ts"),
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    workersDev: false,
    env: {
      WEBHOOK_QUEUE: queues.WEBHOOK_QUEUE,
      GITHUB_WEBHOOK_SECRET: secrets.GITHUB_WEBHOOK_SECRET,
      GITHUB_CHECK_WEBHOOK_SECRET: secrets.GITHUB_CHECK_WEBHOOK_SECRET,
      GITHUB_SPEND_WEBHOOK_SECRET: secrets.GITHUB_SPEND_WEBHOOK_SECRET,
    },
  });

  const api = yield* Cloudflare.Worker("api", {
    name: `${prefix}-api`,
    main: app("apps/api/src/index.ts"),
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    workersDev: false,
    // The 15-minute usage poll and relay sweep, the hourly dead-letter check, the daily price
    // check, and the operator digest (apps/api/src/effect/scheduled.ts tells them apart).
    crons: ["0 * * * *", "*/15 * * * *", "30 6 * * *", "0 13 * * *"],
    env: {
      DB: db,
      DEAD_LETTERS: deadLetters,
      ...queues,
      ...durableObjects,
      ...secrets,
      ...archives,
      ...(yield* email),
      EVALUATIONS: Cloudflare.Workflow("evaluations", { className: "EvaluationWorkflow" }),
      FLAGS: flags,
      AI: Cloudflare.Workers.AI(),
      CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata(),
      AGENT_LIMITER: Cloudflare.RateLimit("AGENT_LIMITER", {
        namespaceId: 4102,
        simple: { limit: 300, period: 60 },
      }),
      AI_LIMITER: Cloudflare.RateLimit("AI_LIMITER", {
        namespaceId: 4103,
        simple: { limit: 60, period: 60 },
      }),
      AUTH_LIMITER: Cloudflare.RateLimit("AUTH_LIMITER", {
        namespaceId: 4104,
        simple: { limit: 30, period: 60 },
      }),
      AI_GATEWAY_ID: `${prefix}-ai-gateway`,
      BETTER_AUTH_URL: dashboardUrl,
      DASHBOARD_URL: dashboardUrl,
      AGENTS_MCP_URL: dashboardUrl === "" ? "" : `${dashboardUrl}/mcp`,
      BETTER_AUTH_SECRET: yield* authSecret(config, dev),
      GITHUB_APP_ID: config.githubAppId,
      GITHUB_APP_SLUG: config.githubAppSlug,
      GITHUB_APP_CLIENT_ID: config.githubAppClientId,
      GITHUB_APP_CLIENT_SECRET: config.githubAppClientSecret,
      GITHUB_CHECKS_APP_ID: config.githubChecksAppId,
      GITHUB_SPEND_APP_ID: config.githubSpendAppId,
      DEAD_LETTER_ALERT_THRESHOLD: "10",
      ...localSignIn(dev),
      ...present("BOAT_OAUTH_CLIENT_ID", config.boatOauthClientId, same),
      ...present("GROUNDBOX_OAUTH_CLIENT_ID", config.groundboxOauthClientId, same),
      ...present("FEEDBACK_EMAIL", config.feedbackEmail, same),
      ...present("ACCESS_TEAM_DOMAIN", config.accessTeamDomain, same),
      ...present("ACCESS_AUD", config.accessAud, same),
      ...present("POSTHOG_TOKEN", config.posthogToken, same),
      ...present("LOOPS_API_KEY", config.loopsApiKey, same),
    },
  });

  // Building the images needs Docker, which `alchemy dev` only uses when asked to.
  if (config.containers)
    yield* Effect.all(
      CONTAINERS.map((container) => bindContainer(api, prefix, container)),
      { concurrency: "unbounded" },
    );

  yield* Effect.all(
    Object.entries(QUEUES).map(([binding, queue]) =>
      Cloudflare.Queues.Consumer(`${queue.name}-consumer`, {
        queueId: queues[binding].queueId,
        scriptName: api.workerName,
        deadLetterQueue: queue.dlq ? webhookDlq.queueName : undefined,
        settings: { batchSize: queue.batchSize, maxRetries: queue.maxRetries },
      }),
    ),
    { concurrency: "unbounded" },
  );

  yield* Cloudflare.Queues.Consumer("github-webhooks-dlq-consumer", {
    queueId: webhookDlq.queueId,
    scriptName: api.workerName,
    settings: { batchSize: 10, maxRetries: 10 },
  });

  const agents = yield* Cloudflare.Worker("agents", {
    name: `${prefix}-agents`,
    main: app("apps/agents/src/index.ts"),
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    workersDev: false,
    // The skills it serves are Markdown files, imported as text.
    rules: [{ type: "Text", globs: ["**/*.md"] }],
    env: {
      API: api,
      MCP_URL: `${dashboardUrl}/mcp`,
      AUTH_ISSUER: `${dashboardUrl}/api/auth`,
      LIMITER: Cloudflare.RateLimit("LIMITER", {
        namespaceId: 4101,
        simple: { limit: 120, period: 60 },
      }),
    },
  });

  // The landing pages at / and the docs at /docs, built by Astro. The alchemy.new archive ships
  // them prebuilt with a .prebuilt marker, because its deploy has no package manager to build with.
  const site = yield* Cloudflare.Website.StaticSite("site", {
    name: `${prefix}-site`,
    command: "test -f .prebuilt || nub run build",
    cwd: app("apps/site"),
    outdir: app("apps/site/dist"),
    main: app("apps/site/worker/index.ts"),
    compatibility: COMPATIBILITY,
    workersDev: false,
    assets: {
      runWorkerFirst: ["/", "/docs/*", "/ingest/*"],
      htmlHandling: "drop-trailing-slash",
      notFoundHandling: "none",
    },
  });

  // The front door: one host serves the site, the dashboard, the API, webhooks and the MCP server
  // by path (apps/web/worker/index.ts).
  const web = yield* Cloudflare.Website.Vite("web", {
    name: `${prefix}-app`,
    rootDir: app("apps/web"),
    main: "worker/index.ts",
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    ...(yield* hosting(config)),
    ...devServer(dev),
    assets: { runWorkerFirst: true, notFoundHandling: "single-page-application" },
    env: {
      API: api,
      WEBHOOKS: webhooks,
      AGENTS: agents,
      SITE: site,
      ...present("ACCESS_TEAM_DOMAIN", config.accessTeamDomain, same),
      ...present("ACCESS_AUD", config.accessAud, same),
    },
  });

  return { stage, url: web.url, ...(yield* customHostname(config)) };
});
