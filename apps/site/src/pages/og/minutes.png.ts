// The minutes campaign's share image, drawn at build time so it shows the deploy's product name.
import type { APIRoute } from "astro";
import { minutesCard, renderPng } from "../../lib/share-images.mjs";

export const GET: APIRoute = async () =>
  new Response(await renderPng(minutesCard()), { headers: { "Content-Type": "image/png" } });
