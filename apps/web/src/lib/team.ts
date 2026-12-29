import type { Role } from "@kinhin-relay/api-types";
import { api } from "@/lib/api";

// Workspaces people make by name, and who's in one besides GitHub's members (apps/api/src/routes/team.ts).
// All of it is behind the "forges" flag.

const send = <T>(path: string, method: string, body?: Record<string, string>) =>
  api<T>(path, { method, ...(body && { body: JSON.stringify(body) }) });

/** Whether this person can make a workspace by name. No, when it can't be read. */
export async function canCreateWorkspace() {
  try {
    const options = await api<{ create: boolean }>("/workspaces/options");

    return options.create;
  } catch {
    return false;
  }
}

/** Makes a workspace, owned by this person and active from here on. */
export const createWorkspace = (name: string) =>
  send<{ workspace: { id: string; name: string } }>("/workspaces", "POST", { name });

export type InviteRole = Exclude<Role, "owner">;

/** How someone got into the workspace. GitHub adds and removes its own people. */
export type MemberSource = "github" | "creator" | "invite";

export interface PendingInvite {
  id: string;
  email: string;
  role: InviteRole;
  invitedBy: string;
  expiresAt: string;
}

export interface Team {
  /** By user id. */
  sources: Record<string, MemberSource>;
  /** Waiting to be accepted. Only owners and admins get them. */
  invites: PendingInvite[];
  /** An owner or admin, on a relay that sends email. */
  canInvite: boolean;
}

export const getTeam = () => api<Team>("/workspaces/current/team");

export const inviteMember = (email: string, role: InviteRole) =>
  send("/workspaces/current/invites", "POST", { email, role });

export const cancelInvite = (id: string) =>
  send(`/workspaces/current/invites/${encodeURIComponent(id)}`, "DELETE");

export const removeMember = (userId: string) =>
  send(`/workspaces/current/members/${encodeURIComponent(userId)}`, "DELETE");

export const leaveWorkspace = () => send("/workspaces/current/leave", "POST");

export interface InviteView {
  workspace: { name: string };
  /** The address it was sent to, the only one that can accept it. */
  email: string;
  role: InviteRole;
  invitedBy: string;
  /** Whether the signed-in person can accept it, or why not. */
  standing: "ready" | "other_email" | "unverified";
  signedInAs: string;
}

// The token goes in the body, so it stays out of request logs.
export const viewInvite = (token: string) => send<InviteView>("/invites/view", "POST", { token });

export const acceptInvite = (token: string) =>
  send<{ workspace: { id: string; name: string } }>("/invites/accept", "POST", { token });
