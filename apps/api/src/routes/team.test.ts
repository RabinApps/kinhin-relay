import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { syncMemberships } from "../github/memberships.ts";
import { errorCode, forgesEnv, type SentEmail } from "../testing-forges.ts";
import * as testing from "../testing.ts";
import { MAX_CREATED_WORKSPACES } from "../workspaces/create.ts";
import { isPlaceholderInstallation } from "../workspaces/placeholder.ts";

let env: Env;
let sent: SentEmail[];

beforeEach(async () => {
  ({ env, sent } = await forgesEnv());
  vi.spyOn(console, "log").mockImplementation(() => {});
});

type SignedIn = Awaited<ReturnType<typeof testing.signIn>>;

// Makes a workspace through the API and returns its id and the owner's cookie, with it active.
async function make(owner: SignedIn, name = "Acme") {
  const response = await testing.call(env, "/workspaces", owner.cookie, { name });
  expect(response.status).toBe(200);
  const { workspace } = await response.json<{ workspace: { id: string; name: string } }>();

  return { id: workspace.id, cookie: testing.withSetCookies(owner.cookie, response) };
}

const invite = (cookie: string, email: string, role = "member") =>
  testing.call(env, "/workspaces/current/invites", cookie, { email, role });

// From the last invite sent (a new user's welcome email may have come after it).
const lastToken = () =>
  sent.flatMap(({ text }) => /\/invite\/([\w-]+)/.exec(text)?.[1] ?? []).at(-1) ?? "";

const accept = (cookie: string, token: string) =>
  testing.call(env, "/invites/accept", cookie, { token });

const memberRow = async (workspaceId: string, userId: string) => {
  const [row] = await createDb(env.DB)
    .select({ role: schema.workspaceMember.role, source: schema.workspaceMember.source })
    .from(schema.workspaceMember)
    .where(
      and(
        eq(schema.workspaceMember.workspaceId, workspaceId),
        eq(schema.workspaceMember.userId, userId),
      ),
    );

  return row;
};

// Someone who accepted an invite, with the workspace active.
async function invited(workspace: { cookie: string }, role = "member") {
  const person = await testing.signIn(env);
  expect((await invite(workspace.cookie, person.user.email, role)).status).toBe(200);
  const response = await accept(person.cookie, lastToken());
  expect(response.status).toBe(200);

  return { ...person, cookie: testing.withSetCookies(person.cookie, response) };
}

describe("making a workspace", () => {
  test("gives it a placeholder installation, makes its creator the owner and opens it", async () => {
    const owner = await testing.signIn(env);
    const workspace = await make(owner, "  Ünïted Forges  ");
    const current = await testing.call(env, "/workspaces/current", workspace.cookie);
    expect(current.status).toBe(200);

    const body = await current.json<{
      workspace: { name: string; slug: string; installationId: number };
    }>();

    expect(body).toMatchObject({ role: "owner", ownerPending: false, installations: [] });
    expect(body.workspace.name).toBe("Ünïted Forges");
    expect(body.workspace.slug).toMatch(/^[a-z-]+-[0-9a-f]{10}$/);
    expect(isPlaceholderInstallation(body.workspace.installationId)).toBe(true);
    expect(Number.isSafeInteger(body.workspace.installationId)).toBe(true);
    expect(await memberRow(workspace.id, owner.user.id)).toEqual({
      role: "owner",
      source: "creator",
    });
  });

  test("the same name twice makes two workspaces, neither with a GitHub login's slug", async () => {
    const owner = await testing.signIn(env);
    await make(owner, "acme");
    await make(owner, "acme");

    const slugs = await createDb(env.DB)
      .select({ slug: schema.workspace.slug })
      .from(schema.workspace);

    expect(new Set(slugs.map((row) => row.slug)).size).toBe(2);
    expect(slugs).not.toContainEqual({ slug: "acme" });
  });

  test.each(["", "   ", "x".repeat(61), "a\nb", "a\u202Eb"])(
    "refuses the name %j",
    async (name) => {
      const owner = await testing.signIn(env);
      expect((await testing.call(env, "/workspaces", owner.cookie, { name })).status).toBe(400);
    },
  );

  test("stops at a cap", async () => {
    const owner = await testing.signIn(env);

    for (let i = 0; i < MAX_CREATED_WORKSPACES; i += 1) await make(owner, `Team ${i}`);
    const response = await testing.call(env, "/workspaces", owner.cookie, { name: "One more" });
    expect(await errorCode(response)).toBe("TOO_MANY_WORKSPACES");
  });

  test("Better Auth's own endpoint stays off", async () => {
    const owner = await testing.signIn(env);

    const response = await testing.call(env, "/auth/organization/create", owner.cookie, {
      name: "Acme",
      slug: "acme",
    });

    expect(response.ok).toBe(false);
  });

  test("with the flag off, nothing here exists", async () => {
    const owner = await testing.signIn(env);
    const workspace = await make(owner);
    const off = { ...env, FLAGS: undefined };
    const options = await testing.call(off, "/workspaces/options", owner.cookie);
    expect(await options.json()).toEqual({ create: false });

    const answers = await Promise.all([
      testing.call(off, "/workspaces", owner.cookie, { name: "Acme" }),
      testing.call(off, "/workspaces/current/team", workspace.cookie),
      testing.call(off, "/workspaces/current/invites", workspace.cookie, {
        email: "ada@example.com",
        role: "member",
      }),
      testing.call(off, "/workspaces/current/leave", workspace.cookie, {}),
      testing.call(off, "/invites/view", owner.cookie, { token: "x" }),
      testing.call(off, "/invites/accept", owner.cookie, { token: "x" }),
    ]);

    expect(answers.map((response) => response.status)).toEqual(answers.map(() => 404));
  });
});

describe("invites", () => {
  test("the person invited sees who asked, joins with the role, and has the workspace open", async () => {
    const owner = await testing.signIn(env);
    const workspace = await make(owner);
    const person = await testing.signIn(env);
    // The address is matched in any case.
    expect((await invite(workspace.cookie, person.user.email.toUpperCase(), "admin")).status).toBe(
      200,
    );
    expect(sent.at(-1)?.to).toBe(person.user.email);
    const token = lastToken();
    const view = await testing.call(env, "/invites/view", person.cookie, { token });
    expect(await view.json()).toMatchObject({
      workspace: { name: "Acme" },
      role: "admin",
      invitedBy: owner.user.name,
      standing: "ready",
    });
    const accepted = await accept(person.cookie, token);
    expect(accepted.status).toBe(200);
    expect(await memberRow(workspace.id, person.user.id)).toEqual({
      role: "admin",
      source: "invite",
    });
    const cookie = testing.withSetCookies(person.cookie, accepted);
    expect((await testing.call(env, "/workspaces/current", cookie)).status).toBe(200);
  });

  test("the token is only in the email, and the table holds its hash", async () => {
    const workspace = await make(await testing.signIn(env));
    const response = await invite(workspace.cookie, "ada@example.com");
    const token = lastToken();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(await response.text()).not.toContain(token);
    const rows = await createDb(env.DB).select().from(schema.workspaceInvitation);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  test("someone signed in as another address can't accept, and is told whose it is", async () => {
    const workspace = await make(await testing.signIn(env));
    await invite(workspace.cookie, "ada@example.com");
    const other = await testing.signIn(env);
    const token = lastToken();
    const view = await testing.call(env, "/invites/view", other.cookie, { token });
    expect(await view.json()).toMatchObject({ standing: "other_email", email: "ada@example.com" });
    const response = await accept(other.cookie, token);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("This invite is for ada@example.com");
    expect(await memberRow(workspace.id, other.user.id)).toBeUndefined();
  });

  test("the right address isn't enough while it's unverified", async () => {
    const workspace = await make(await testing.signIn(env));
    const person = await testing.signIn(env);
    await invite(workspace.cookie, person.user.email);
    await createDb(env.DB)
      .update(schema.user)
      .set({ emailVerified: false })
      .where(eq(schema.user.id, person.user.id));
    const response = await accept(person.cookie, lastToken());
    expect(await errorCode(response)).toBe("INVITE_FOR_ANOTHER_EMAIL");
    expect(await memberRow(workspace.id, person.user.id)).toBeUndefined();
  });

  test("signed out, an invite can't be read or accepted", async () => {
    const workspace = await make(await testing.signIn(env));
    await invite(workspace.cookie, "ada@example.com");
    const token = lastToken();
    expect((await testing.call(env, "/invites/view", "", { token })).status).toBe(401);
    expect((await accept("", token)).status).toBe(401);
  });

  test("works once, even for two requests at the same moment", async () => {
    const workspace = await make(await testing.signIn(env));
    const person = await testing.signIn(env);
    await invite(workspace.cookie, person.user.email);
    const token = lastToken();
    const both = await Promise.all([accept(person.cookie, token), accept(person.cookie, token)]);
    expect(both.map((response) => response.status).sort()).toEqual([200, 404]);
    // Taken out again, they can't use the old link to come back.
    await testing.call(
      env,
      `/workspaces/current/members/${person.user.id}`,
      workspace.cookie,
      undefined,
      "DELETE",
    );
    expect(await errorCode(await accept(person.cookie, token))).toBe("INVITE_INVALID");
    expect(await memberRow(workspace.id, person.user.id)).toBeUndefined();
  });

  test("stops working once it expires, is cancelled or is replaced", async () => {
    const workspace = await make(await testing.signIn(env));
    const person = await testing.signIn(env);
    const { email } = person.user;

    await invite(workspace.cookie, email);
    const expired = lastToken();
    await createDb(env.DB)
      .update(schema.workspaceInvitation)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await errorCode(await accept(person.cookie, expired))).toBe("INVITE_INVALID");

    await invite(workspace.cookie, email);
    const replaced = lastToken();
    await invite(workspace.cookie, email);
    const cancelled = lastToken();
    expect(await errorCode(await accept(person.cookie, replaced))).toBe("INVITE_INVALID");

    const team = await testing.call(env, "/workspaces/current/team", workspace.cookie);
    const { invites } = await team.json<{ invites: { id: string; email: string }[] }>();
    expect(invites).toMatchObject([{ email, role: "member" }]);
    const path = `/workspaces/current/invites/${invites[0]?.id}`;
    expect((await testing.call(env, path, workspace.cookie, undefined, "DELETE")).status).toBe(200);
    expect(await errorCode(await accept(person.cookie, cancelled))).toBe("INVITE_INVALID");
    expect(await memberRow(workspace.id, person.user.id)).toBeUndefined();
  });

  test("stops working when whoever sent it is no longer an owner or admin", async () => {
    const workspace = await make(await testing.signIn(env));
    const admin = await invited(workspace, "admin");
    const person = await testing.signIn(env);
    expect((await invite(admin.cookie, person.user.email)).status).toBe(200);
    const token = lastToken();
    await testing.call(
      env,
      `/workspaces/current/members/${admin.user.id}`,
      workspace.cookie,
      undefined,
      "DELETE",
    );
    expect(await errorCode(await accept(person.cookie, token))).toBe("INVITE_INVALID");
  });

  test("only owners and admins invite, and nobody invites an owner", async () => {
    const workspace = await make(await testing.signIn(env));
    const member = await invited(workspace);
    expect((await invite(member.cookie, "ada@example.com")).status).toBe(403);
    const admin = await invited(workspace, "admin");
    expect((await invite(admin.cookie, "ada@example.com", "owner")).status).toBe(400);
    expect((await invite(admin.cookie, "ada@example.com", "admin")).status).toBe(200);
    expect(await errorCode(await invite(admin.cookie, member.user.email))).toBe("ALREADY_A_MEMBER");
    // Members don't see who's invited.
    const team = await testing.call(env, "/workspaces/current/team", member.cookie);
    expect(await team.json()).toMatchObject({ invites: [], canInvite: false });
  });

  test("another workspace's invite can't be cancelled", async () => {
    const mine = await make(await testing.signIn(env));
    const theirs = await make(await testing.signIn(env));
    await invite(theirs.cookie, "ada@example.com");
    const [row] = await createDb(env.DB).select().from(schema.workspaceInvitation);
    const path = `/workspaces/current/invites/${row?.id}`;
    expect((await testing.call(env, path, mine.cookie, undefined, "DELETE")).status).toBe(404);
  });

  test("a deploy without email says so", async () => {
    const workspace = await make(await testing.signIn(env));

    const response = await testing.call(
      { ...env, EMAIL: undefined },
      "/workspaces/current/invites",
      workspace.cookie,
      { email: "ada@example.com", role: "member" },
    );

    expect(await errorCode(response)).toBe("INVITES_UNAVAILABLE");
  });
});

describe("with GitHub's own members", () => {
  test("accepting an invite takes over a GitHub membership, which a sync then leaves alone", async () => {
    const owner = await testing.signIn(env);
    const workspace = await make(owner);
    const person = await testing.signIn(env);
    await invite(workspace.cookie, person.user.email, "admin");
    const db = createDb(env.DB);
    await db.insert(schema.workspaceMember).values({
      id: crypto.randomUUID(),
      workspaceId: workspace.id,
      userId: person.user.id,
      role: "member",
      source: "github",
    });
    expect((await accept(person.cookie, lastToken())).status).toBe(200);
    expect(await memberRow(workspace.id, person.user.id)).toEqual({
      role: "admin",
      source: "invite",
    });
    // GitHub shows them nothing any more.
    expect(await syncMemberships(db, person.user.id, [])).toEqual({ joined: [], removed: [] });
    expect(await syncMemberships(db, owner.user.id, [])).toEqual({ joined: [], removed: [] });
    expect(await memberRow(workspace.id, person.user.id)).toBeDefined();
    expect(await memberRow(workspace.id, owner.user.id)).toBeDefined();
  });

  test("they can't be removed or leave here", async () => {
    const owner = await testing.signIn(env);
    const workspace = await testing.createWorkspace(env, owner.cookie, "GitHub Co", "github-co");
    const member = await testing.joinWorkspace(env, workspace.workspace.id, "member");

    const removed = await testing.call(
      env,
      `/workspaces/current/members/${member.user.id}`,
      workspace.cookie,
      undefined,
      "DELETE",
    );

    expect(await errorCode(removed)).toBe("MEMBER_FROM_GITHUB");
    const left = await testing.call(env, "/workspaces/current/leave", member.cookie, {});
    expect(await errorCode(left)).toBe("MEMBER_FROM_GITHUB");
  });
});

describe("removing and leaving", () => {
  test("an owner or admin removes someone, and the workspace closes for them", async () => {
    const workspace = await make(await testing.signIn(env));
    const admin = await invited(workspace, "admin");
    const member = await invited(workspace);
    const db = createDb(env.DB);
    await db.insert(schema.machine).values({
      id: "m1",
      userId: member.user.id,
      name: "Laptop",
      tokenHash: "h1",
      source: "connect",
    });
    await db.insert(schema.machineWorkspace).values({ machineId: "m1", workspaceId: workspace.id });

    const response = await testing.call(
      env,
      `/workspaces/current/members/${member.user.id}`,
      admin.cookie,
      undefined,
      "DELETE",
    );

    expect(response.status).toBe(200);
    expect((await testing.call(env, "/workspaces/current", member.cookie)).status).toBe(409);
    expect(await db.select().from(schema.machineWorkspace)).toEqual([]);
  });

  test("members can't remove anyone, and admins can't remove an owner", async () => {
    const owner = await testing.signIn(env);
    const workspace = await make(owner);
    const admin = await invited(workspace, "admin");
    const member = await invited(workspace);
    const path = `/workspaces/current/members/${owner.user.id}`;
    expect((await testing.call(env, path, member.cookie, undefined, "DELETE")).status).toBe(403);
    expect(await errorCode(await testing.call(env, path, admin.cookie, undefined, "DELETE"))).toBe(
      "FORBIDDEN",
    );
    expect(await memberRow(workspace.id, owner.user.id)).toBeDefined();
  });

  test("the last owner stays, and two owners can't both leave at once", async () => {
    const owner = await testing.signIn(env);
    const workspace = await make(owner);
    const second = await invited(workspace, "admin");
    const leave = (cookie: string) => testing.call(env, "/workspaces/current/leave", cookie, {});
    expect(await errorCode(await leave(workspace.cookie))).toBe("LAST_OWNER");
    await createDb(env.DB)
      .update(schema.workspaceMember)
      .set({ role: "owner" })
      .where(eq(schema.workspaceMember.userId, second.user.id));
    const both = await Promise.all([leave(workspace.cookie), leave(second.cookie)]);
    expect(both.map((response) => response.status).sort()).toEqual([200, 409]);
  });
});
