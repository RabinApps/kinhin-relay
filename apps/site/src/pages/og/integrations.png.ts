// The integrations index's share image, drawn at build time so it shows the deploy's product name.
import type { APIRoute } from "astro";
import { integrationsCard, renderPng } from "../../lib/share-images.mjs";

export const GET: APIRoute = async () =>
  new Response(await renderPng(integrationsCard()), { headers: { "Content-Type": "image/png" } });
