/**
 * Workspaces people make by name, and who is in one: invites by email, removing members and leaving.
 * The work is in src/workspaces. All of it is behind the "forges" flag.
 */
import { AppError } from "@kinhin-relay/errors";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { canManage } from "../auth/roles.ts";
import { createDb, schema } from "../db/index.ts";
import { sendEmail } from "../email.ts";
import type { RequestInput } from "../effect/request.ts";
import { evaluateFlag, flagTargeting, isFlagOn, requireFlag } from "../flags.ts";
import { isWorkspaceMember } from "../github/installations.ts";
import type { RequestContext } from "../request-context.ts";
import { createWorkspace, workspaceNameSchema } from "../workspaces/create.ts";
import {
  acceptInvite,
  cancelInvite,
  createInvite,
  findInvite,
  INVITE_DAYS,
  inviteSchema,
  inviteStanding,
  pendingInvites,
} from "../workspaces/invites.ts";
import { memberSources, removeMember } from "../workspaces/members.ts";
import { setActiveWorkspace } from "./github.ts";

const CreateBody = z.object({ name: workspaceNameSchema });

const TokenBody = z.object({ token: z.string().max(200) });

const requireForges = requireFlag("forges");

export const teamRoutes = {
  // What someone without a workspace can do. GET /api/flags needs a workspace, so this answers for
  // them.
  options: async (c: RequestContext) => ({ create: await isFlagOn(c, "forges") }),

  create: async (c: RequestContext, input: RequestInput) => {
    await requireForges(c);
    const parsed = CreateBody.safeParse(input.body);

    if (!parsed.success)
      throw new AppError("INVALID_REQUEST", {
        message: "Give the workspace a name of up to 60 characters.",
      });

    const workspace = await createWorkspace(createDb(c.env.DB), c.var.user!, parsed.data.name);
    await setActiveWorkspace(c, input, workspace.id);

    return { workspace };
  },

  // How each member got in, and for owners and admins the invites that are waiting.
  team: async (c: RequestContext) => {
    await requireForges(c);
    const { db, workspace, role } = c.var;

    const [sources, invites] = await Promise.all([
      memberSources(db, workspace.id),
      canManage(role) ? pendingInvites(db, workspace.id) : [],
    ]);

    return { sources, invites, canInvite: canManage(role) && Boolean(c.env.EMAIL) };
  },

  invite: async (c: RequestContext, input: RequestInput) => {
    await requireForges(c);

    if (!c.env.EMAIL) throw new AppError("INVITES_UNAVAILABLE");
    const parsed = inviteSchema.safeParse(input.body);

    if (!parsed.success)
      throw new AppError("INVALID_REQUEST", {
        message: "Give an email address, and a role of admin or member.",
      });

    const { workspace } = c.var;
    const user = c.var.user!;

    const { token, ...invite } = await createInvite(createDb(c.env.DB), {
      workspaceId: workspace.id,
      inviterId: user.id,
      ...parsed.data,
    });

    await sendEmail(c.env, {
      to: invite.email,
      template: "workspace-invite",
      context: {
        token,
        workspaceName: workspace.name,
        inviterName: user.name,
        role: invite.role,
        days: INVITE_DAYS,
      },
    });

    return { invite };
  },

  cancelInvite: async (c: RequestContext, { params }: RequestInput) => {
    await requireForges(c);

    if (!(await cancelInvite(createDb(c.env.DB), c.var.workspace.id, params.inviteId ?? "")))
      throw new AppError("NOT_FOUND");

    return { ok: true };
  },

  removeMember: async (c: RequestContext, { params }: RequestInput) => {
    await requireForges(c);
    await removeMember(createDb(c.env.DB), c.var.workspace.id, params.userId ?? "", {
      userId: c.var.user!.id,
      role: c.var.role ?? "",
    });

    return { ok: true };
  },

  leave: async (c: RequestContext) => {
    await requireForges(c);
    const userId = c.var.user!.id;
    await removeMember(createDb(c.env.DB), c.var.workspace.id, userId, {
      userId,
      role: c.var.role ?? "",
    });

    return { ok: true };
  },

  // What the invite page shows before someone accepts. The link's token is the permission to read
  // it, and comes in the body, since URLs end up in logs.
  viewInvite: async (c: RequestContext, { body }: RequestInput) => {
    const { found, user } = await openInvite(c, body);

    return {
      workspace: { name: found.workspace.name },
      email: found.email,
      role: found.role,
      invitedBy: found.invitedBy,
      standing: inviteStanding(user, found.email),
      signedInAs: user.email,
    };
  },

  acceptInvite: async (c: RequestContext, input: RequestInput) => {
    const { found, user, db } = await openInvite(c, input.body);
    await acceptInvite(db, user, found);
    await setActiveWorkspace(c, input, found.workspace.id);
    // The role they ended up with, which can be higher than the invite's.
    const membership = await isWorkspaceMember(db, found.workspace.id, user.id);

    return {
      workspace: { id: found.workspace.id, name: found.workspace.name },
      role: membership?.role ?? found.role,
    };
  },
};

// The invite and the signed-in person, both read fresh from the primary. The flag is asked with the
// invite's workspace, since the person isn't in it yet.
async function openInvite(c: RequestContext, body: RequestInput["body"]) {
  const parsed = TokenBody.safeParse(body);

  if (!parsed.success) throw new AppError("INVITE_INVALID");
  const db = createDb(c.env.DB);

  const [found, [user]] = await Promise.all([
    findInvite(db, parsed.data.token),
    db.select().from(schema.user).where(eq(schema.user.id, c.var.user!.id)).limit(1),
  ]);

  if (!found || !user) throw new AppError("INVITE_INVALID");
  const targeting = flagTargeting({ user: c.var.user, workspace: found.workspace });

  if (!(await evaluateFlag(c.env.FLAGS, "forges", targeting))) throw new AppError("INVITE_INVALID");

  return { found, user, db };
}
