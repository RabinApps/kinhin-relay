import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { GitHubRateLimitError } from "./github-api.ts";
import { clearInstallationTokens, keepInstallationToken } from "./github-app.ts";
import { type SharedTokenAnswer, workspaceInstallationToken } from "./workspace-token.ts";
import { stub } from "../testing.ts";
import { appPrivateKey, fakeGitHub, mintsTokens } from "../testing-github.ts";

function envWith(installationToken: (installationId: number) => Promise<SharedTokenAnswer>) {
  const asked: string[] = [];

  const env = stub<Env>({
    GITHUB_APP_ID: "1001",
    GITHUB_APP_PRIVATE_KEY: appPrivateKey,
    ROUTER: {
      getByName: (workspaceId: string) => {
        asked.push(workspaceId);

        return { installationToken };
      },
    },
  });

  return { env, asked };
}

describe("workspaceInstallationToken", () => {
  beforeEach(() => {
    clearInstallationTokens();
    // Minting directly, as the App would without its Router.
    fakeGitHub([mintsTokens("ghs_direct")]);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  test("asks the workspace's Router once, then reuses its token", async () => {
    const answer = vi.fn(async () => ({ token: "ghs_shared", expiresAt: Date.now() + 3_600_000 }));
    const { env, asked } = envWith(answer);
    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_shared");
    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_shared");
    expect(asked).toEqual(["ws_1"]);
    expect(answer).toHaveBeenCalledWith(7);
  });

  test("uses a token already in this isolate without asking", async () => {
    keepInstallationToken(7, { token: "ghs_held", expiresAt: Date.now() + 3_600_000 });

    const { env, asked } = envWith(async () => {
      throw new Error("not asked");
    });

    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_held");
    expect(asked).toEqual([]);
  });

  test("rebuilds the Router's rate limit as GitHubRateLimitError", async () => {
    const { env } = envWith(async () => ({
      rateLimited: true,
      retryAfter: 30,
      message: "GitHub is refusing new installation tokens for now",
    }));

    const error = await workspaceInstallationToken(env, "ws_1", 7).catch((caught) => caught);
    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect(error.retryAfter).toBe(30);
  });

  test("mints directly when the Router can't be reached or the work has no workspace", async () => {
    const { env } = envWith(async () => {
      throw new Error("Durable Object reset");
    });

    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_direct");
    expect(await workspaceInstallationToken(env, undefined, 7)).toBe("ghs_direct");
  });
});
