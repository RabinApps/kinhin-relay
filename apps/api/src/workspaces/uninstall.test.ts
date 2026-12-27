import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { accountDeletionPlan, deleteAccount } from "../account-deletion.ts";
import { type Db, createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { recheckMemberships, recordInstaller, syncMemberships } from "../github/memberships.ts";
import { releasesToken } from "../machines/runner-releases.ts";
import { forgetInstallation } from "../operator/admin-delete.ts";
import {
  accountUsage,
  pollActionsUsage,
  workspaceActionsUsage,
} from "../providers/minutes/actions-billing.ts";
import { sweepTargets } from "../routing/pick-sweep.ts";
import * as testing from "../testing.ts";
import { appPrivateKey, fakeGitHub, uninstalls } from "../testing-github.ts";
import { createAuth } from "../auth/auth.ts";
import { createWorkspace } from "./create.ts";
import { isPlaceholderInstallation } from "./placeholder.ts";
import { keepsWorkspace } from "./uninstall.ts";

let env: Env;
let db: Db;
let purged: string[];

beforeEach(async () => {
  purged = [];

  const objects = {
    getByName: (id: string) => ({ purge: async () => void purged.push(id) }),
  };

  env = await testing.createTestEnv({
    env: {
      GITHUB_APP_PRIVATE_KEY: appPrivateKey,
      MACHINE_LINK: testing.stub<Env["MACHINE_LINK"]>(objects),
      ROUTER: testing.stub<Env["ROUTER"]>(objects),
    },
  });
  db = createDb(env.DB);
  vi.spyOn(console, "log").mockImplementation(() => {});
  // Nothing here may reach GitHub.
  fakeGitHub([]);

  return () => vi.unstubAllGlobals();
});

const workspaceRow = async (id: string) => {
  const [row] = await db.select().from(schema.workspace).where(eq(schema.workspace.id, id));

  return row;
};

const membersOf = async (workspaceId: string) => {
  const rows = await db
    .select()
    .from(schema.workspaceMember)
    .where(eq(schema.workspaceMember.workspaceId, workspaceId));

  return Object.fromEntries(rows.map((row) => [row.userId, `${row.role} ${row.source}`]));
};

async function githubWorkspace(name = "acme") {
  const owner = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, owner.cookie, name, name);

  return { ...workspace, owner };
}

async function addMember(
  workspaceId: string,
  role: string,
  source: "github" | "invite" | "creator",
  createdAt = new Date(),
) {
  const person = await testing.signIn(env);
  await db.insert(schema.workspaceMember).values({
    id: crypto.randomUUID(),
    workspaceId,
    userId: person.user.id,
    role,
    source,
    createdAt,
  });

  return person;
}

async function connectForge(workspaceId: string) {
  const id = crypto.randomUUID();
  await db.insert(schema.forgeConnection).values({
    id,
    workspaceId,
    forge: "gitea",
    serverUrl: "https://gitea.example.com",
    scopeKind: "organization",
    scope: "acme",
    token: "sealed",
    tokenHint: "abcd",
    webhookSecret: "sealed",
  });

  return id;
}

const addRepo = (id: number, installationId: number, connectionId: string | null = null) =>
  db.insert(schema.githubRepository).values({
    id,
    installationId,
    connectionId,
    fullName: `acme/r${Math.abs(id)}`,
    private: true,
    githubStateAt: new Date(),
  });

const addJob = (id: number, repositoryId: number, installationId: number) =>
  db.insert(schema.workflowJob).values({
    id,
    installationId,
    repositoryId,
    repositoryFullName: `acme/r${Math.abs(repositoryId)}`,
    runId: id,
    runAttempt: 1,
    headSha: "abc",
    name: "test",
    labels: [],
    kind: "pick",
    status: "queued",
    githubCreatedAt: new Date(Date.now() - 60_000),
  });

describe("uninstalling the GitHub App", () => {
  test("deletes a workspace people only have through GitHub, as ever", async () => {
    const workspace = await githubWorkspace();
    await addMember(workspace.id, "member", "github");
    expect(await keepsWorkspace(db, workspace.id)).toBe(false);
    await forgetInstallation(env, db, workspace.installationId);
    expect(await workspaceRow(workspace.id)).toBeUndefined();
    expect(await db.select().from(schema.githubInstallation)).toEqual([]);
    expect(purged).toContain(workspace.id);
  });

  test("keeps one connected to another forge, with that forge's rows and an owner", async () => {
    const workspace = await githubWorkspace();
    const member = await addMember(workspace.id, "member", "github");
    const connection = await connectForge(workspace.id);
    await addRepo(5, workspace.installationId);
    await addRepo(-5, workspace.installationId, connection);
    await addJob(50, 5, workspace.installationId);
    await addJob(-50, -5, workspace.installationId);
    await db.insert(schema.machine).values({
      id: "runner",
      workspaceId: workspace.id,
      installationId: workspace.installationId,
      githubRunnerId: 1,
      name: "Runner",
      tokenHash: "h",
      source: "github",
    });
    await db.insert(schema.repoRunnerOrder).values([
      {
        workspaceId: workspace.id,
        repositoryId: 5,
        repository: "acme/r5",
        runnerOrder: "{}",
        updatedAt: new Date(),
      },
      {
        workspaceId: workspace.id,
        repositoryId: -5,
        repository: "acme/r5",
        runnerOrder: "{}",
        updatedAt: new Date(),
      },
    ]);

    expect(await keepsWorkspace(db, workspace.id)).toBe(true);
    await forgetInstallation(env, db, workspace.installationId);

    const kept = await workspaceRow(workspace.id);
    expect(kept).toMatchObject({ name: "acme", slug: "acme" });
    expect(isPlaceholderInstallation(kept!.installationId)).toBe(true);
    const installations = await db.select().from(schema.githubInstallation);
    expect(installations).toMatchObject([
      { id: kept!.installationId, accountType: "Workspace", installerGithubId: null },
    ]);
    const { installationId } = kept!;
    expect(await db.select().from(schema.githubRepository)).toMatchObject([
      { id: -5, installationId },
    ]);
    expect(await db.select().from(schema.workflowJob)).toMatchObject([{ id: -50, installationId }]);
    expect(await db.select().from(schema.repoRunnerOrder)).toMatchObject([{ repositoryId: -5 }]);
    expect(await db.select().from(schema.machine)).toEqual([]);
    expect(purged).toEqual(["runner"]);
    expect(await membersOf(workspace.id)).toEqual({
      [workspace.owner.user.id]: "owner creator",
      [member.user.id]: "member github",
    });

    // The queue delivers the webhook again.
    await forgetInstallation(env, db, workspace.installationId);
    expect(await workspaceRow(workspace.id)).toEqual(kept);

    // GitHub shows neither of them the installation now: the owner stays and the member goes.
    await syncMemberships(db, workspace.owner.user.id, []);
    await syncMemberships(db, member.user.id, []);
    expect(await membersOf(workspace.id)).toEqual({
      [workspace.owner.user.id]: "owner creator",
    });
  });

  test("a failure partway changes nothing, and the retry finishes", async () => {
    const workspace = await githubWorkspace();
    await connectForge(workspace.id);
    await addRepo(-5, workspace.installationId);
    // The batch's last step fails.
    await env.DB.prepare(
      "create trigger stop before delete on github_installation begin select raise(abort, 'stop'); end",
    ).run();
    await expect(forgetInstallation(env, db, workspace.installationId)).rejects.toThrow();
    expect(await workspaceRow(workspace.id)).toMatchObject({
      installationId: workspace.installationId,
    });
    expect(await db.select().from(schema.githubInstallation)).toHaveLength(1);
    await env.DB.prepare("drop trigger stop").run();
    await forgetInstallation(env, db, workspace.installationId);
    const kept = await workspaceRow(workspace.id);
    expect(isPlaceholderInstallation(kept!.installationId)).toBe(true);
    expect(await db.select().from(schema.githubRepository)).toMatchObject([
      { installationId: kept!.installationId },
    ]);
  });

  test("keeps one with an invited member, and gives it an owner when it has none", async () => {
    const workspace = await githubWorkspace();
    const earlier = new Date(Date.now() - 60_000);
    const member = await addMember(workspace.id, "member", "invite", earlier);
    const admin = await addMember(workspace.id, "admin", "invite");
    // The owner lost the installation to a sync before the webhook came.
    await syncMemberships(db, workspace.owner.user.id, []);
    await forgetInstallation(env, db, workspace.installationId);
    expect(await membersOf(workspace.id)).toEqual({
      [member.user.id]: "member invite",
      [admin.user.id]: "owner invite",
    });
  });

  test("goes back to whoever installed the App, not to a member they invited", async () => {
    const workspace = await githubWorkspace();
    const member = await addMember(workspace.id, "member", "invite");
    await recordInstaller(db, workspace.installationId, workspace.owner.githubId);
    await syncMemberships(db, workspace.owner.user.id, []);
    await forgetInstallation(env, db, workspace.installationId);
    expect(await membersOf(workspace.id)).toEqual({
      [member.user.id]: "member invite",
      [workspace.owner.user.id]: "owner creator",
    });
  });

  test("gives a connected workspace nobody is left in back to whoever installed the App", async () => {
    const workspace = await githubWorkspace();
    await connectForge(workspace.id);
    await recordInstaller(db, workspace.installationId, workspace.owner.githubId);
    await syncMemberships(db, workspace.owner.user.id, []);
    expect(await membersOf(workspace.id)).toEqual({});
    await forgetInstallation(env, db, workspace.installationId);
    expect(await membersOf(workspace.id)).toEqual({ [workspace.owner.user.id]: "owner creator" });
  });

  test("deletes a connected workspace that nobody could open", async () => {
    const workspace = await githubWorkspace();
    await connectForge(workspace.id);
    await syncMemberships(db, workspace.owner.user.id, []);
    await forgetInstallation(env, db, workspace.installationId);
    expect(await workspaceRow(workspace.id)).toBeUndefined();
  });
});

describe("membership", () => {
  test("installing the App doesn't turn an invited member into a GitHub one", async () => {
    const workspace = await githubWorkspace();
    const person = await addMember(workspace.id, "member", "invite");
    await recordInstaller(db, workspace.installationId, person.githubId);
    expect((await membersOf(workspace.id))[person.user.id]).toBe("owner invite");
  });

  test("someone with no GitHub account has nothing to recheck; a refused token still does", async () => {
    const person = await testing.signIn(env);
    const auth = createAuth(env);
    const later = Date.now() + 24 * 60 * 60 * 1000;
    await db
      .update(schema.account)
      .set({ accessToken: null })
      .where(eq(schema.account.userId, person.user.id));
    expect(await recheckMemberships(auth, db, person.user.id, later)).toBe("unverified");
    await db.delete(schema.account).where(eq(schema.account.userId, person.user.id));
    expect(await recheckMemberships(auth, db, person.user.id, later)).toBe("fresh");
  });
});

describe("a workspace with no GitHub installation", () => {
  test("is left out of everything that asks GitHub", async () => {
    const { user } = await testing.signIn(env);
    const { id } = await createWorkspace(db, user, "Acme");
    const { installationId } = (await workspaceRow(id))!;
    await addRepo(-7, installationId);
    await addJob(-70, -7, installationId);
    const queued = vi.fn();

    const withQueue = {
      ...env,
      INSTALLATION_TASKS: testing.stub<Env["INSTALLATION_TASKS"]>({ sendBatch: queued }),
    };

    await pollActionsUsage(withQueue);
    expect(queued).not.toHaveBeenCalled();
    expect(await accountUsage(db, installationId)).toBeNull();
    expect(await workspaceActionsUsage(db, id)).toEqual({ accounts: [] });
    expect(await sweepTargets(db, Date.now())).toEqual([]);
    expect(await releasesToken(env, db)).toBeUndefined();
    // Whatever slips through is answered here, without a call.
    await expect(appInstallationToken(env, installationId)).rejects.toMatchObject({ status: 404 });
  });

  test("goes with its last member's account, and passes on when others are in it", async () => {
    const uninstalled: number[] = [];
    fakeGitHub([uninstalls(uninstalled)]);
    const owner = await testing.signIn(env);
    await db
      .update(schema.account)
      .set({ accessToken: null })
      .where(eq(schema.account.userId, owner.user.id));
    const alone = await createWorkspace(db, owner.user, "Alone");
    const shared = await createWorkspace(db, owner.user, "Shared");
    const next = await addMember(shared.id, "member", "invite");
    const plan = await accountDeletionPlan(db, owner.user.id);
    expect(plan).toMatchObject({
      deleted: [{ name: "Alone" }],
      kept: [{ name: "Shared" }],
      lastMember: [],
    });
    await deleteAccount(env, db, owner.user.id, plan, []);
    expect(await workspaceRow(alone.id)).toBeUndefined();
    expect(await membersOf(shared.id)).toEqual({ [next.user.id]: "owner invite" });
    expect(uninstalled).toEqual([]);
  });
});
