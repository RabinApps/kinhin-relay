import { parseError } from "@kinhin-relay/errors";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CurrentWorkspace } from "@/lib/workspace";
import type { JsonObject } from "@kinhin-relay/api-types";

import { AppError } from "@kinhin-relay/errors";
import { api } from "./api.ts";
import * as session from "./session.ts";

// What the API answers, by route. A rejection with an API error answers with its status and code;
// undefined from readSession means the session couldn't be read.
const readSession = vi.fn<() => Promise<object | null | undefined>>();
const getCurrentWorkspace = vi.fn<() => Promise<object>>();
const listWorkspaces = vi.fn<() => Promise<object[]>>();
const setActive = vi.fn<(body: JsonObject) => void>();

// What the API answers to any other call the dashboard makes.
let otherAnswer = new AppError("INTERNAL_ERROR");

// What the API answers: an error with this status and, when given, this code.
const apiError = (status: number, code?: string) =>
  parseError(code ? { error: { code, message: code } } : null, status);

const errorResponse = (error: AppError) =>
  Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });

async function answer(path: string, init?: RequestInit): Promise<Response> {
  if (path === "/api/auth/get-session") {
    const read = await readSession();

    return read === undefined ? Response.json(null, { status: 500 }) : Response.json(read);
  }

  if (path === "/api/auth/organization/list") return Response.json(await listWorkspaces());

  if (path === "/api/auth/organization/set-active") {
    setActive(JSON.parse(String(init?.body)));

    return Response.json(null);
  }

  if (path === "/api/auth/sign-out") return Response.json({ success: true });

  if (path === "/api/workspaces/current") {
    try {
      return Response.json(await getCurrentWorkspace());
    } catch (error) {
      if (error instanceof AppError) return errorResponse(error);
      throw error;
    }
  }

  return errorResponse(otherAnswer);
}

// Any other call the dashboard makes, answered with this error.
const hear = async (error: AppError) => {
  otherAnswer = error;
  await api("/machines").catch(() => undefined);
};

const user = (over: JsonObject = {}) => ({
  session: { id: "s1", activeOrganizationId: "w1", updatedAt: "2026-11-12T00:00:00.000Z" },
  user: { id: "u1", name: "Ada", email: "a@x", termsVersion: "1", privacyVersion: "1", ...over },
});

// The session the dashboard holds once the API answers with this one.
async function signedInAs(read: JsonObject) {
  readSession.mockResolvedValue(read);
  const current = await session.cachedSession();

  if (!current) throw new Error("not signed in");

  return current;
}

const workspace = (name = "Acme") => ({ workspace: { id: "w1", name }, role: "owner" });

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.useRealTimers();
  readSession.mockReset();
  getCurrentWorkspace.mockReset();
  session.forgetSession();
  vi.stubGlobal("window", { location: { hostname: "localhost" } });
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => answer(input, init));
});

afterEach(() => vi.unstubAllGlobals());

describe("the session the route guards read", () => {
  test("is read from the API once, then reused on every navigation", async () => {
    readSession.mockResolvedValue(user());
    await session.cachedSession();
    await session.cachedSession();
    await session.cachedSession();
    expect(readSession).toHaveBeenCalledTimes(1);
  });

  test("isn't kept when it couldn't be read, so the next navigation asks again", async () => {
    readSession.mockResolvedValueOnce(undefined).mockResolvedValueOnce(user());
    expect(await session.cachedSession()).toBeNull();
    expect((await session.cachedSession())?.user.id).toBe("u1");
  });

  test("is checked again in the background once stale, re-running the guards when it changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    readSession.mockResolvedValue(user());
    await session.cachedSession();

    vi.setSystemTime(Date.now() + session.REVALIDATE_MS);
    readSession.mockResolvedValue(user({ termsVersion: "2" }));
    // Still answers at once with the copy...
    expect((await session.cachedSession())?.user.termsVersion).toBe("1");
    await settle();
    // ...and the guards run again with the new one.
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((await session.cachedSession())?.user.termsVersion).toBe("2");
  });

  test("doesn't re-run the guards when only timestamps moved", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    readSession.mockResolvedValue(user());
    await session.cachedSession();
    vi.setSystemTime(Date.now() + session.REVALIDATE_MS);
    readSession.mockResolvedValue(user());
    await session.cachedSession();
    await settle();
    expect(onChange).not.toHaveBeenCalled();
  });

  test("keeps the copy when a background check can't reach the API", async () => {
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    const signedIn = await signedInAs(user());
    readSession.mockResolvedValue(undefined);
    await session.revalidateSession();
    expect(onChange).not.toHaveBeenCalled();
    expect(await session.cachedSession()).toBe(signedIn);
  });

  test("is checked at once when the API answers 401, and a sign-out re-runs the guards", async () => {
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    readSession.mockResolvedValue(user());
    await session.cachedSession();
    readSession.mockResolvedValue(null);
    await hear(apiError(401));
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(await session.cachedSession()).toBeNull();
  });

  test("is dropped on sign-out", async () => {
    readSession.mockResolvedValue(user());
    await session.cachedSession();
    await session.signOut();
    readSession.mockResolvedValue(null);
    expect(await session.cachedSession()).toBeNull();
  });
});

describe("the workspace the route guards read", () => {
  test("is read once per workspace, and again for a different one", async () => {
    getCurrentWorkspace.mockResolvedValue(workspace());
    await session.cachedWorkspace("w1");
    await session.cachedWorkspace("w1");
    expect(getCurrentWorkspace).toHaveBeenCalledTimes(1);
    await session.cachedWorkspace("w2");
    expect(getCurrentWorkspace).toHaveBeenCalledTimes(2);
  });

  test("re-runs the guards when the API says it's gone", async () => {
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    getCurrentWorkspace.mockResolvedValue(workspace());
    await session.cachedWorkspace("w1");
    getCurrentWorkspace.mockRejectedValue(apiError(409, "NO_ACTIVE_WORKSPACE"));
    await hear(apiError(409, "NO_ACTIVE_WORKSPACE"));
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);
    // The guard reads it again, which fails and sends them to /welcome.
    await expect(session.cachedWorkspace("w1")).rejects.toThrow();
  });

  test("re-runs the guards when it changed, such as a rename", async () => {
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    getCurrentWorkspace.mockResolvedValue(workspace());
    await session.cachedWorkspace("w1");
    getCurrentWorkspace.mockResolvedValue(workspace("Acme Inc"));
    await session.revalidateWorkspace();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((await session.cachedWorkspace("w1")).workspace.name).toBe("Acme Inc");
  });

  test("keeps the copy when a background check fails for another reason", async () => {
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    getCurrentWorkspace.mockResolvedValue(workspace());
    await session.cachedWorkspace("w1");
    getCurrentWorkspace.mockRejectedValue(apiError(500));
    await session.revalidateWorkspace();
    expect(onChange).not.toHaveBeenCalled();
    expect(getCurrentWorkspace).toHaveBeenCalledTimes(2);
  });
});

describe("waiting for GitHub to name the installer", () => {
  const made = "2026-11-14T12:00:00.000Z";

  const pending = (ownerPending: boolean): CurrentWorkspace => ({
    workspace: { id: "w1", name: "Acme", slug: "acme", logo: null, createdAt: made },
    role: "member",
    ownerPending,
    installations: [],
    provider: null,
  });

  test("only while the owner is pending on a freshly made workspace", () => {
    const at = Date.parse(made);
    expect(session.awaitingOwner(pending(true), at + 5_000)).toBe(true);
    expect(session.awaitingOwner(pending(false), at + 5_000)).toBe(false);
    expect(session.awaitingOwner(pending(true), at + session.OWNER_WAIT_MS)).toBe(false);
  });

  test("checks the workspace every few seconds and re-runs the guards once the role changes", async () => {
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    getCurrentWorkspace.mockResolvedValue(pending(true));
    await session.cachedWorkspace("w1");

    vi.useFakeTimers();
    const stop = session.watchForOwner();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getCurrentWorkspace).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();

    getCurrentWorkspace.mockResolvedValue({ ...pending(false), role: "owner" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(await session.cachedWorkspace("w1")).toMatchObject({ role: "owner" });

    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(getCurrentWorkspace).toHaveBeenCalledTimes(3);
  });
});

describe("a link that names its workspace", () => {
  test("switches to it by id or slug, and leaves the active one alone otherwise", async () => {
    listWorkspaces.mockResolvedValue([
      { id: "w1", slug: "acme" },
      { id: "w2", slug: "studio" },
    ]);
    setActive.mockClear();
    const current = await signedInAs(user());

    expect(await session.activateNamedWorkspace(current, "Studio")).toBe("w2");
    expect(setActive).toHaveBeenCalledWith({ organizationId: "w2" });
    setActive.mockClear();
    expect(await session.activateNamedWorkspace(current, "w1")).toBe("w1");
    expect(await session.activateNamedWorkspace(current, "someone-elses")).toBeNull();
    expect(setActive).not.toHaveBeenCalled();
  });
});
