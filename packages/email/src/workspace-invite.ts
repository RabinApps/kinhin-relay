import { PRODUCT_NAME } from "@kinhin-relay/brand";
import { escapeHtml, renderEmailCard, strong, type RenderedEmail } from "./card.ts";

/** An invite to a workspace. The link works once, for the address it was sent to. */
export function renderWorkspaceInviteEmail(ctx: {
  workspaceName: string;
  inviterName: string;
  role: "admin" | "member";
  email: string;
  days: number;
  inviteUrl: string;
}): RenderedEmail {
  const as = ctx.role === "admin" ? "an admin" : "a member";
  const next = `To accept, open the invite and sign in as ${ctx.email}. The link works for ${ctx.days} days.`;
  const ignore = "If you don't know them, you can ignore this email.";

  return renderEmailCard({
    subject: `${ctx.inviterName} invited you to ${ctx.workspaceName} on ${PRODUCT_NAME}`,
    preheader: `Join ${ctx.workspaceName} as ${as}.`,
    eyebrow: "Invite",
    title: `Join ${ctx.workspaceName}`,
    bodyHtml: [
      `${strong(ctx.inviterName)} invited you to join the ${strong(ctx.workspaceName)} workspace on ${PRODUCT_NAME} as ${as}.`,
      "<br><br>",
      escapeHtml(next),
    ].join(""),
    text: [
      `Join ${ctx.workspaceName}`,
      "",
      `${ctx.inviterName} invited you to join the ${ctx.workspaceName} workspace on ${PRODUCT_NAME} as ${as}.`,
      "",
      next,
      "",
      ctx.inviteUrl,
      "",
      ignore,
    ].join("\n"),
    cta: { url: ctx.inviteUrl, label: "Open the invite →" },
    footNoteHtml: escapeHtml(ignore),
  });
}
