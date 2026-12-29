import type { RequestContext } from "./request-context.ts";
import type { RequestInput } from "./effect/request.ts";
/**
 * Unsubscribe links for emails people get on a schedule (the weekly digest), so turning one off
 * needs no sign-in. The link carries the user, the workspace and the email type, signed with
 * BETTER_AUTH_SECRET; opening it shows a button, since mail scanners open links on their own, and
 * the POST (the button, or a mail client's one-click unsubscribe per RFC 8058) turns that email off
 * for that workspace. Links from the first digests carry no workspace and turn the type off.
 */
import { type BrandColors, COLORS, LOCKUP, PRODUCT_NAME } from "@kinhin-relay/brand";
import { escapeHtml } from "@kinhin-relay/email";
import { base64url, fromBase64url } from "./base64url.ts";
import { eq } from "drizzle-orm";
import { createDb, schema } from "./db/index.ts";
import { dashboardUrl } from "./email.ts";
import type { Env } from "./env.ts";
import {
  isNotificationType,
  type NotificationType,
  setNotification,
  setWorkspaceNotification,
} from "./notifications.ts";

// What each email is called on the page, for the types an unsubscribe link can turn off.
const NAMES: Partial<Record<NotificationType, string>> = {
  "weekly-digest": "the weekly CI digest",
  "integration-problem": "integration problem emails",
  "runner-offline": "offline runner emails",
  "runner-problem": "runner problem emails",
  "routing-problem": "routing problem emails",
};

const encoder = new TextEncoder();

function key(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

const payload = (userId: string, workspaceId: string | null, type: string) =>
  encoder.encode(
    workspaceId === null
      ? `unsubscribe:${userId}:${type}`
      : `unsubscribe:${userId}:${workspaceId}:${type}`,
  );

const encode = (value: string) => base64url(encoder.encode(value));
const decode = (value: string) => new TextDecoder().decode(fromBase64url(value));

/** `<user>.<workspace>.<type>.<signature>`, the ids base64url'd since they can hold any character. */
export async function unsubscribeToken(
  secret: string,
  userId: string,
  workspaceId: string,
  type: NotificationType,
) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await key(secret, "sign"),
    payload(userId, workspaceId, type),
  );

  return `${encode(userId)}.${encode(workspaceId)}.${type}.${base64url(new Uint8Array(signature))}`;
}

/**
 * The user, workspace and email type a token names, or null when it's not one we signed. The
 * first digests' links have no workspace part (`<user>.<type>.<signature>`): workspace is null.
 */
export async function readUnsubscribeToken(secret: string, token: string) {
  const parts = token.split(".");

  const [user, workspace, type, signature] =
    parts.length === 3 ? [parts[0], null, parts[1], parts[2]] : parts;

  if (parts.length > 4 || !user || workspace === "" || !type || !signature) return null;

  if (!isNotificationType(type)) return null;

  try {
    const userId = decode(user);
    const workspaceId = workspace === null || workspace === undefined ? null : decode(workspace);

    const ok = await crypto.subtle.verify(
      "HMAC",
      await key(secret, "verify"),
      fromBase64url(signature),
      payload(userId, workspaceId, type),
    );

    return ok ? { userId, workspaceId, type } : null;
  } catch {
    return null;
  }
}

export async function unsubscribeUrl(
  env: Pick<Env, "DASHBOARD_URL" | "BETTER_AUTH_URL" | "BETTER_AUTH_SECRET">,
  userId: string,
  workspaceId: string,
  type: NotificationType,
) {
  return `${dashboardUrl(env)}/api/unsubscribe/${await unsubscribeToken(env.BETTER_AUTH_SECRET, userId, workspaceId, type)}`;
}

// The page's colors for one theme, as CSS variables.
const themeColors = (c: BrandColors) =>
  `--bg:${c.bg};--card:${c.surface};--line:${c.line};--ink:${c.ink};--body:${c.ink2};--accent:${c.accent};--hover:${c.accentHover};--on-accent:${c.accentInk};--link:${c.accentText}`;

function page(env: Env, title: string, body: string, status: 200 | 404 = 200) {
  const settings = `${dashboardUrl(env)}/settings/notifications`;

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex"><title>${title} · ${PRODUCT_NAME}</title>
<style>
:root{color-scheme:light dark;${themeColors(COLORS.light)}}
@media(prefers-color-scheme:dark){:root{${themeColors(COLORS.dark)}}}
*{box-sizing:border-box}
body{margin:0;font:16px/1.6 Geist,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--ink)}
main{max-width:520px;margin:12vh auto;padding:0 20px}
.brand{display:flex;align-items:center;gap:8px;margin-bottom:16px;font-size:18px;font-weight:700;letter-spacing:-.03em}
.brand span{border:1px solid;border-radius:10px;padding:0 8px;font:500 10px/18px 'Geist Mono',ui-monospace,Menlo,Consolas,monospace;letter-spacing:.08em}
.brand svg,.brand span{color:var(--link)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:32px}
h1{font-size:24px;line-height:1.3;letter-spacing:-.03em;margin:0 0 12px;overflow-wrap:anywhere}
p{color:var(--body);margin:0 0 20px}
.card p:last-child{margin:0}
button{font:inherit;font-weight:500;font-size:15px;line-height:20px;background:var(--accent);color:var(--on-accent);border:0;border-radius:10px;padding:13px 20px;cursor:pointer}
button:hover{background:var(--hover)}
a{color:var(--link)}
</style></head>
<body><main><div class="brand"><svg width="20" height="20" viewBox="0 0 64 64" fill="none" aria-hidden="true"><circle cx="32" cy="32" r="28" stroke="currentColor" stroke-width="6"/></svg>${LOCKUP.word}${LOCKUP.badge && `<span>${LOCKUP.badge}</span>`}</div>
<div class="card"><h1>${title}</h1>${body}<p><a href="${settings}">Email settings</a></p></div></main></body></html>`;

  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

const notFound = (env: Env) =>
  page(
    env,
    "This link doesn't work",
    "<p>It may be cut off. You can still turn emails off in your settings.</p>",
    404,
  );

// What a link's token names, with the email's name on the page, or null for a link that doesn't
// work (including one for a workspace that's gone).
async function linkOf(env: Env, token: string) {
  const found = await readUnsubscribeToken(env.BETTER_AUTH_SECRET, token);
  const name = found && NAMES[found.type];

  if (!name) return null;

  if (found.workspaceId === null) return { ...found, workspaceId: null, name };

  const [workspace] = await createDb(env.DB)
    .select({ name: schema.workspace.name })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, found.workspaceId));

  return workspace
    ? {
        ...found,
        workspaceId: found.workspaceId,
        name: `${name} for ${escapeHtml(workspace.name)}`,
      }
    : null;
}

export const unsubscribeRoutes = {
  byToken: async (c: RequestContext, input: RequestInput) => {
    const link = await linkOf(c.env, input.params.token ?? "");

    if (!link) return notFound(c.env);

    return page(
      c.env,
      `Unsubscribe from ${link.name}?`,
      `<p>You'll stop getting it at this address. Other emails stay as they are.</p>
<form method="post" style="margin-bottom:20px"><button type="submit">Unsubscribe</button></form>`,
    );
  },
  // The button above, and mail clients' one-click unsubscribe, which POSTs
  // "List-Unsubscribe=One-Click" to the List-Unsubscribe URL.
  postByToken: async (c: RequestContext, input: RequestInput) => {
    const link = await linkOf(c.env, input.params.token ?? "");

    if (!link) return notFound(c.env);
    const db = createDb(c.env.DB);
    await (link.workspaceId === null
      ? setNotification(db, link.userId, link.type, false)
      : setWorkspaceNotification(db, link.userId, link.workspaceId, link.type, false));

    return page(
      c.env,
      "You're unsubscribed",
      `<p>You won't get ${link.name} anymore. Turn it back on any time in your settings.</p>`,
    );
  },
};
