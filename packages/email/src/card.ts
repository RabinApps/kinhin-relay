import { COLORS, LOCKUP, PRODUCT_NAME } from "@kinhin-relay/brand";

/**
 * The email shell every template shares. Its colors are the brand's dark theme. Web fonts don't
 * load in most mail clients, so the fallback stacks are the design: sans for the headline, body and
 * button, mono for the badge, eyebrow, links and code.
 */

export type RenderedEmail = {
  subject: string;
  text: string;
  html: string;
  /** Extra headers, such as List-Unsubscribe. Each must be on Email Sending's allowlist. */
  headers?: Record<string, string>;
};

export type EmailCardInput = {
  subject: string;
  /** Inbox preview line, hidden in the body. */
  preheader: string;
  /** Short mono uppercase label above the title, such as "Security". */
  eyebrow?: string;
  /** Plain muted line above the title instead of an eyebrow, such as a workspace and its dates. */
  overline?: string;
  title: string;
  /** May include pre-escaped markup (from `strong()` or `code()`). Escape user values first. */
  bodyHtml: string;
  text: string;
  cta?: { url: string; label: string };
  footNoteHtml?: string;
};

const SANS =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif,'Apple Color Emoji','Segoe UI Emoji'";

const MONO = "ui-monospace,'SF Mono',SFMono-Regular,Menlo,Consolas,monospace";

const C = COLORS.dark;

// The accent at 10% and 40% over the page background: Outlook draws neither rgba() nor 8-digit hex.
const BADGE_FILL = "#0b1323";
const BADGE_EDGE = "#1b396c";

/** The shell's fonts and colors, for templates that draw their own rows. */
export const EMAIL_STYLE = {
  SANS,
  MONO,
  PANEL: C.surface,
  LINE: C.line,
  INK: C.ink,
  BODY: C.ink2,
  MUTED: C.mute,
  /** Brand, links, progress and running jobs. */
  ACCENT: C.accent,
  /** Passed, online. */
  PASS: C.pass,
  /** Needs attention. */
  WARN: C.warn,
  /** Failed. */
  FAIL: C.fail,
} as const;

const { PANEL, LINE, INK, BODY, MUTED, ACCENT } = EMAIL_STYLE;

/**
 * Adds Gmail and Yahoo's one-click unsubscribe (RFC 8058). Email Sending turns down a send whose
 * List-Unsubscribe isn't https, so a local http URL leaves the headers off.
 */
export function withUnsubscribe(email: RenderedEmail, url: string | undefined): RenderedEmail {
  if (!url?.startsWith("https://")) return email;

  return {
    ...email,
    headers: {
      "List-Unsubscribe": `<${url}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
}

/** Escaped emphasis for bodyHtml. */
export function strong(value: string): string {
  return `<strong style="color:${INK};font-weight:600;">${escapeHtml(value)}</strong>`;
}

/** Escaped inline code for bodyHtml. */
export function code(value: string): string {
  return `<code style="font-family:${MONO};font-size:13px;color:${INK};">${escapeHtml(value)}</code>`;
}

/** Escaped link for bodyHtml. */
export function link(href: string, label: string): string {
  return `<a href="${escapeHtml(href)}" style="color:${C.accentText};text-decoration:underline;">${escapeHtml(label)}</a>`;
}

/**
 * Dark card shared by every email. Each table sets its background twice, as an attribute and a
 * style, and every text has its own color, so the card stays readable in a client that drops the
 * body's background or inverts the colors.
 */
export function renderEmailCard(input: EmailCardInput): RenderedEmail {
  const cta = input.cta
    ? `<tr><td style="padding-bottom:20px;">
          <table role="presentation" cellpadding="0" cellspacing="0"><tr>
            <td bgcolor="${ACCENT}" style="background-color:${ACCENT};border-radius:10px;">
              <a href="${escapeHtml(input.cta.url)}" style="display:inline-block;padding:13px 20px;font-family:${SANS};font-size:15px;line-height:20px;font-weight:500;color:${C.accentInk};text-decoration:none;">${escapeHtml(input.cta.label)}</a>
            </td>
          </tr></table>
        </td></tr>
        <tr><td style="font-family:${SANS};font-size:13px;line-height:1.5;color:${MUTED};word-break:break-all;">
          Or paste this link into your browser:<br>
          <a href="${escapeHtml(input.cta.url)}" style="font-family:${MONO};font-size:12.5px;color:${C.accentText};text-decoration:none;">${escapeHtml(input.cta.url)}</a>
        </td></tr>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background-color:${C.bg};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(input.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${C.bg}" style="background-color:${C.bg};">
<tr><td align="center" style="padding:40px 16px;">
  <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;">
    <tr><td style="padding:0 0 16px;">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td style="padding-right:8px;font-size:0;line-height:0;"><img src="https://relay.kinhin.dev/favicon.png" width="28" height="28" alt="" style="display:block;border:0;"></td>
        <td style="padding-right:10px;font-family:${SANS};font-size:18px;line-height:28px;font-weight:700;letter-spacing:-.03em;color:${INK};">${escapeHtml(LOCKUP.word)}</td>
        ${LOCKUP.badge && `<td><span style="display:inline-block;padding:0 8px;background-color:${BADGE_FILL};border:1px solid ${BADGE_EDGE};border-radius:10px;font-family:${MONO};font-size:10px;line-height:18px;font-weight:500;letter-spacing:.08em;color:${C.accentText};">${escapeHtml(LOCKUP.badge)}</span></td>`}
      </tr></table>
    </td></tr>
    <tr><td bgcolor="${PANEL}" style="background-color:${PANEL};border:1px solid ${LINE};border-radius:12px;padding:32px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        ${input.eyebrow ? `<tr><td style="font-family:${MONO};font-size:11.5px;font-weight:500;letter-spacing:.14em;text-transform:uppercase;color:${C.accentText};padding-bottom:10px;">${escapeHtml(input.eyebrow)}</td></tr>` : ""}
        ${input.overline ? `<tr><td style="font-family:${SANS};font-size:14px;color:${MUTED};padding-bottom:8px;">${escapeHtml(input.overline)}</td></tr>` : ""}
        <tr><td style="font-family:${SANS};font-size:24px;line-height:1.3;font-weight:700;letter-spacing:-.03em;color:${INK};padding-bottom:12px;">${escapeHtml(input.title)}</td></tr>
        <tr><td style="font-family:${SANS};font-size:15.5px;line-height:1.6;color:${BODY};padding-bottom:${input.cta ? 24 : 2}px;">${input.bodyHtml}</td></tr>
        ${cta}
      </table>
    </td></tr>
    <tr><td align="center" style="font-family:${SANS};font-size:12.5px;line-height:1.6;color:${MUTED};padding:20px 4px 0;">
      ${input.footNoteHtml ?? PRODUCT_NAME}<br>Rabin Apps, LLC
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;

  return { subject: input.subject, text: input.text, html };
}
