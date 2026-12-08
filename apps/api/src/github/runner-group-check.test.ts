import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { clearListedPages } from "./github-api.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { runnerGroupCheck } from "./runner-group-check.ts";
import * as testing from "../testing.ts";
import { fakeGitHub, runnerGroup } from "../testing-github.ts";

// The org's Default runner group lets only repo 301 use its runners.
beforeEach(() =>
  fakeGitHub(runnerGroup({ id: 1, name: "Default", visibility: "selected", repositoryIds: [301] })),
);

afterEach(() => {
  vi.unstubAllGlobals();
  clearListedPages();
});

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

test("lists the repos the Default runner group leaves out, and why", async () => {
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Groups", "groups");
  testing.holdInstallationToken(workspace.installationId);
  const db = createDb(env.DB);
  const now = new Date();
  await db.insert(schema.githubRepository).values(
    [
      { id: 301, fullName: "acme/in", private: true },
      { id: 302, fullName: "acme/out", private: true },
      { id: 303, fullName: "acme/open", private: false },
      { id: 304, fullName: "acme/gone", private: true, removedAt: now },
    ].map((repo) => ({ ...repo, installationId: workspace.installationId, githubStateAt: now })),
  );
  const installation = { id: workspace.installationId, login: "acme", type: "Organization" };
  expect(await runnerGroupCheck(env, db, installation)).toEqual({
    groupName: "Default",
    settingsUrl: "https://github.com/organizations/acme/settings/actions/runner-groups/1",
    blocked: [
      { repositoryId: 302, block: "not_selected" },
      { repositoryId: 303, block: "public" },
    ],
  });
  expect(await runnerGroupCheck(env, db, { ...installation, type: "User" })).toBeNull();
});
