import { PRODUCT_NAME } from "@kinhin-relay/brand";
import { escapeHtml, renderEmailCard, strong, type RenderedEmail } from "./card.ts";

const DOCS = "https://github.com/RabinApps/kinhin-relay#readme";

/** First sign-in: point at the one command that gets a machine connected. */
export function renderWelcomeEmail(ctx: {
  name?: string;
  dashboardUrl: string;
  /** They signed up with an emailed code rather than GitHub. */
  byEmail?: boolean;
}): RenderedEmail {
  const dashboardUrl = ctx.dashboardUrl.replace(/\/$/, "");
  const name = ctx.name?.trim();
  const hello = name ? `Hi ${name},` : "Hi,";

  return renderEmailCard({
    subject: `Welcome to ${PRODUCT_NAME}`,
    preheader: "Connect your machine with kinhin-relay connect, then route a job to it.",
    eyebrow: "Welcome",
    title: "Your account is ready",
    bodyHtml: `${escapeHtml(hello)} run ${strong("kinhin-relay connect")} on the machine you want CI jobs to run on. The dashboard opens so you can approve it, and the machine starts taking the jobs you route to it.`,
    text: [
      `Welcome to ${PRODUCT_NAME}`,
      "",
      `${hello} run \`kinhin-relay connect\` on the machine you want CI jobs to run on. The dashboard opens so you can approve it, and the machine starts taking the jobs you route to it.`,
      "",
      `Dashboard: ${dashboardUrl}`,
      `Setup notes: ${DOCS}`,
    ].join("\n"),
    cta: { url: dashboardUrl, label: "Open the dashboard" },
    footNoteHtml: `You're getting this because you signed in to ${PRODUCT_NAME} with ${ctx.byEmail ? "this address" : "GitHub"}.`,
  });
}
