import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../env.ts";
import {
  forgetStoredGitHubApp,
  saveStoredGitHubApp,
  useStoredGitHubApp,
} from "../github/stored-app.ts";
import { app } from "../app.ts";
import { createTestEnv } from "../testing.ts";
import { appManifest } from "./setup.ts";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

// A deploy from alchemy.new: no App settings and no dashboard URL.
const oneClickEnv = () =>
  createTestEnv({
    env: {
      GITHUB_APP_ID: "",
      GITHUB_APP_SLUG: "",
      GITHUB_APP_CLIENT_ID: "",
      GITHUB_APP_CLIENT_SECRET: "",
      BETTER_AUTH_URL: "",
      DASHBOARD_URL: "",
      AGENTS_MCP_URL: "",
      PROVIDER_TOKEN_KEY: { get: async () => KEY },
    },
  });

const created = {
  appId: 42,
  slug: "kinhin-relay-mine",
  clientId: "Iv1.abc",
  clientSecret: "client-secret",
  privateKey: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
  owner: "octo-org",
  htmlUrl: "https://github.com/apps/kinhin-relay-mine",
  origin: "https://kinhin-relay-prod-app.example.workers.dev",
};

afterEach(() => {
  forgetStoredGitHubApp();
  vi.unstubAllGlobals();
});

describe("a deploy without a GitHub App", () => {
  it("asks for one, and offers GitHub's form with this relay's manifest", async () => {
    const env = await oneClickEnv();

    const status = await app.request("https://relay.test/api/setup", {}, env);
    expect(await status.json()).toEqual({ needsGitHubApp: true, emailSignIn: false });

    const start = await app.request(
      "https://relay.test/api/setup/github-app",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organization: "octo-org" }),
      },
      env,
    );

    // SAFETY: the route answers { action, manifest } (setupRoutes.githubApp).
    const body = (await start.json()) as { action: string; manifest: string };

    expect(body.action).toMatch(
      /^https:\/\/github\.com\/organizations\/octo-org\/settings\/apps\/new\?state=/,
    );
    expect(JSON.parse(body.manifest)).toEqual(appManifest("https://relay.test"));
  });

  it("fills the env from the saved App, and keeps only the first", async () => {
    const env = await oneClickEnv();

    await saveStoredGitHubApp(env, created);
    await expect(saveStoredGitHubApp(env, created)).rejects.toThrow();

    const reading: Env = { ...env };
    await useStoredGitHubApp(reading);

    expect(reading.GITHUB_APP_ID).toBe("42");
    expect(reading.GITHUB_APP_SLUG).toBe("kinhin-relay-mine");
    expect(reading.GITHUB_APP_CLIENT_SECRET).toBe("client-secret");
    expect(await reading.GITHUB_APP_PRIVATE_KEY.get()).toBe(created.privateKey);
    expect(reading.BETTER_AUTH_URL).toBe(created.origin);
    expect(reading.AGENTS_MCP_URL).toBe(`${created.origin}/mcp`);
  });
});

describe("a deploy with its own GitHub App", () => {
  it("refuses to make another", async () => {
    const env = await createTestEnv();

    const status = await app.request("https://relay.test/api/setup", {}, env);
    expect(await status.json()).toEqual({ needsGitHubApp: false, emailSignIn: false });

    const start = await app.request(
      "https://relay.test/api/setup/github-app",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      env,
    );

    expect(start.status).toBe(409);
  });
});
