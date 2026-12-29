import { z } from "zod";
import { AppError } from "@kinhin-relay/errors";
import type { RequestInput } from "../effect/request.ts";
import type { RequestContext } from "../request-context.ts";
import { redirect } from "../web-response.ts";
import { appJwt, importAppPrivateKey } from "../github/github-app.ts";
import { signInstallState, verifyInstallState } from "../github/github.ts";
import { hasDeployedGitHubApp, saveStoredGitHubApp } from "../github/stored-app.ts";
import { log } from "../log.ts";
import { PRODUCT_NAME } from "@kinhin-relay/brand";
import { emailSignInAvailable } from "../auth/email-sign-in.ts";

// The first-run page of a deploy with no GitHub App (apps/web/src/routes/login.tsx).
//
// 1. GET /api/setup tells the dashboard whether this relay still needs its App.
// 2. POST /api/setup/github-app answers with GitHub's "new App" form address and the App manifest
//    for it: the permissions and events docs/github-app.md lists, and this relay's URLs. The
//    dashboard posts the manifest there, under the person's account or the organization they
//    name, and GitHub shows them the App to create.
// 3. GitHub sends them back to GET /api/setup/github-app/callback with a one-time code. The code
//    converts into the App's id, keys and secrets. The App's webhook secret becomes this deploy's
//    GITHUB_WEBHOOK_SECRET, the one the webhooks Worker checks, and the App is saved
//    (src/github/stored-app.ts). Then they sign in with it.
//
// Only a relay with no App answers 2 and 3, and the first App saved is the only one kept.

const SetupBody = z.object({
  // An organization to create the App under, instead of the person's own account.
  organization: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{0,39}$/)
    .optional(),
});

// GitHub's answer to POST /app-manifests/{code}/conversions.
const Conversion = z.object({
  id: z.number(),
  slug: z.string(),
  client_id: z.string(),
  client_secret: z.string(),
  pem: z.string(),
  html_url: z.string(),
  owner: z.object({ login: z.string() }),
});

// GitHub caps an App's name at 34 characters, and names are unique across GitHub, so the name
// carries the relay's host. The person can change it on GitHub's form.
function appName(origin: string) {
  const host = new URL(origin).hostname.split(".")[0] ?? "relay";

  return `${PRODUCT_NAME} ${host}`.slice(0, 34);
}

/** The App manifest for a relay served at `origin`. */
export function appManifest(origin: string) {
  return {
    name: appName(origin),
    url: origin,
    hook_attributes: { url: `${origin}/api/webhooks/github`, active: true },
    redirect_url: `${origin}/api/setup/github-app/callback`,
    // The install's own setup route comes first: GitHub signs the installer in during the
    // install and sends them to the first callback URL (docs/github-app.md).
    callback_urls: [`${origin}/api/github/setup`, `${origin}/api/auth/callback/github`],
    request_oauth_on_install: true,
    setup_on_update: true,
    public: false,
    default_permissions: {
      actions: "write",
      administration: "write",
      checks: "write",
      pull_requests: "write",
      metadata: "read",
      organization_self_hosted_runners: "write",
      organization_administration: "read",
      email_addresses: "read",
      plan: "read",
    },
    default_events: ["repository", "workflow_job", "workflow_run", "pull_request"],
  };
}

const newAppUrl = (organization: string | undefined) =>
  organization
    ? `https://github.com/organizations/${encodeURIComponent(organization)}/settings/apps/new`
    : "https://github.com/settings/apps/new";

async function convert(code: string) {
  const response = await fetch(
    `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
    {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "kinhin-relay-gateway",
        "x-github-api-version": "2022-11-28",
      },
    },
  );

  if (!response.ok) throw new AppError("GITHUB_UNAVAILABLE");

  return Conversion.parse(await response.json());
}

// Points the new App's webhook at this deploy's secret, so the webhooks Worker accepts its
// deliveries without the secret ever leaving Cloudflare.
async function useDeployWebhookSecret(appId: number, pem: string, secret: string) {
  const jwt = await appJwt(String(appId), await importAppPrivateKey(pem));

  const response = await fetch("https://api.github.com/app/hook/config", {
    method: "PATCH",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${jwt}`,
      "content-type": "application/json",
      "user-agent": "kinhin-relay-gateway",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({ secret }),
  });

  if (!response.ok) throw new AppError("GITHUB_UNAVAILABLE");
}

export const setupRoutes = {
  // What the sign-in page offers, read before anyone is signed in.
  status: async (c: RequestContext) => ({
    needsGitHubApp: !hasDeployedGitHubApp(c.env),
    emailSignIn: await emailSignInAvailable(c.env),
  }),

  githubApp: async (c: RequestContext, { body, url }: RequestInput) => {
    if (hasDeployedGitHubApp(c.env)) throw new AppError("GITHUB_APP_ALREADY_SET_UP");
    const parsed = SetupBody.safeParse(body);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");

    const state = await signInstallState(c.env.BETTER_AUTH_SECRET, null, { origin: url.origin });
    const action = `${newAppUrl(parsed.data.organization || undefined)}?state=${encodeURIComponent(state)}`;

    return { action, manifest: JSON.stringify(appManifest(url.origin)) };
  },

  githubAppCallback: async (c: RequestContext, { query, url, response }: RequestInput) => {
    const state = query.state
      ? await verifyInstallState(c.env.BETTER_AUTH_SECRET, query.state)
      : null;

    if (!state?.origin || !query.code) throw new AppError("INVALID_REQUEST");

    // The App's URLs name the origin setup started on, so it's saved from there.
    if (state.origin !== url.origin)
      return redirect(response, `${state.origin}${url.pathname}${url.search}`);

    if (hasDeployedGitHubApp(c.env)) return redirect(response, "/login");

    const app = await convert(query.code);
    const webhookSecret = await c.env.GITHUB_WEBHOOK_SECRET?.get();

    if (webhookSecret) await useDeployWebhookSecret(app.id, app.pem, webhookSecret);

    await saveStoredGitHubApp(c.env, {
      appId: app.id,
      slug: app.slug,
      clientId: app.client_id,
      clientSecret: app.client_secret,
      privateKey: app.pem,
      owner: app.owner.login,
      htmlUrl: app.html_url,
      origin: state.origin,
    });
    log.info("github.app_created", "github app created from the dashboard", {
      slug: app.slug,
      owner: app.owner.login,
    });

    return redirect(response, "/login?setup=created");
  },
};
