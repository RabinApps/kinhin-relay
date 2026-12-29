import { PRODUCT_NAME } from "@kinhin-relay/brand";
import { EMAIL_STYLE, escapeHtml, renderEmailCard, type RenderedEmail } from "./card.ts";

const { INK, LINE, MONO } = EMAIL_STYLE;

/**
 * The code someone asked for to sign in by email. `code` is null when the address is on an account
 * that can only be opened with GitHub: then it says so instead, to whoever reads this mailbox.
 */
export function renderSignInCodeEmail(ctx: {
  code: string | null;
  minutes: number;
  loginUrl: string;
}): RenderedEmail {
  const ignore = "If you didn't ask to sign in, you can ignore this email.";

  if (ctx.code === null) {
    const body =
      "Someone asked for a code to sign in with this address. It belongs to an account that signs in with GitHub, and GitHub hasn't verified the address, so a code can't open it. Sign in with GitHub instead.";

    return renderEmailCard({
      subject: `Sign in to ${PRODUCT_NAME} with GitHub`,
      preheader: "Your account signs in with GitHub.",
      eyebrow: "Sign in",
      title: "Sign in with GitHub",
      bodyHtml: body,
      text: ["Sign in with GitHub", "", body, "", ctx.loginUrl, "", ignore].join("\n"),
      cta: { url: ctx.loginUrl, label: "Go to sign in →" },
      footNoteHtml: escapeHtml(ignore),
    });
  }

  const code = escapeHtml(ctx.code);
  const use = `Enter this code on the page where you asked for it. It works once, for ${ctx.minutes} minutes.`;
  const share = `Nobody from ${PRODUCT_NAME} will ever ask you for this code.`;

  return renderEmailCard({
    subject: `${ctx.code} is your ${PRODUCT_NAME} sign-in code`,
    preheader: `The code works for ${ctx.minutes} minutes.`,
    eyebrow: "Sign in",
    title: "Your sign-in code",
    bodyHtml: [
      use,
      `<div style="margin:22px 0;padding:16px;border:1px solid ${LINE};border-radius:8px;text-align:center;font-family:${MONO};font-size:30px;font-weight:600;letter-spacing:.3em;color:${INK};">${code}</div>`,
      share,
    ].join(""),
    text: ["Your sign-in code", "", ctx.code, "", use, "", share, "", ignore].join("\n"),
    footNoteHtml: escapeHtml(ignore),
  });
}
