import { type Role } from "@kinhin-relay/api-types";
import { api } from "@/lib/api";
import { organization } from "@/lib/auth-client";
import { getTeam, type Team } from "@/lib/team";

// The Members page (#136) reads members and changes roles through Better Auth's stock organization
// endpoints (/api/auth/organization/*); the gateway adds only machine counts. Who's a member comes
// from GitHub (#317). With the "forges" flag on, people can also be invited by email, removed and
// leave (lib/team.ts).

export type Member = {
  id: string;
  userId: string;
  role: string;
  createdAt: string | Date;
  user: { id: string; name: string; email: string; image?: string | null };
};

export type MembersData = {
  members: Member[];
  /** Live machines each user enrolled, by user id. */
  machineCounts: Record<string, number>;
  /** Invites and how each member got in. Null with the "forges" flag off. */
  team: Team | null;
};

/** Better Auth's error code, or a generic message, as a thrown Error. */
class MemberError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

function fail(error: { code?: string; message?: string } | null, fallback: string): never {
  throw new MemberError(error?.message || fallback, error?.code);
}

export async function getMembersData(
  workspaceId: string,
  { withTeam }: { withTeam: boolean },
): Promise<MembersData> {
  const [members, counts, team] = await Promise.all([
    organization.listMembers({ query: { organizationId: workspaceId, limit: 200 } }),
    api<{ counts: Record<string, number> }>("/workspaces/current/machine-counts"),
    withTeam ? getTeam() : null,
  ]);

  if (members.error) fail(members.error, "Couldn't load members.");

  return {
    members: members.data.members,
    machineCounts: counts.counts,
    team,
  };
}

export async function updateMemberRole(workspaceId: string, memberId: string, role: Role) {
  const { error } = await organization.updateMemberRole({
    organizationId: workspaceId,
    memberId,
    role,
  });

  if (error) fail(error, "Couldn't change the role.");
}

/** A friendlier line for Better Auth's error codes. */
export function memberErrorMessage(cause: unknown, fallback: string) {
  const code = cause instanceof MemberError ? cause.code : undefined;

  switch (code) {
    case "YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER":
      return "A workspace needs at least one owner. Make someone else an owner first.";
    default:
      return fallback;
  }
}
