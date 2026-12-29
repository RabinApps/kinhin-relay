// For build configs (Vite, Astro and the Workers' rolldown builds): reads the deploy's product name
// and writes it into the code. Unset or empty means the default.

/** The name a deploy without KINHIN_RELAY_PRODUCT_NAME shows. */
export const DEFAULT_PRODUCT_NAME = "Kinhin Relay";

/** A deploy's product name from its KINHIN_RELAY_PRODUCT_NAME value. */
export function productName(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";

  return trimmed === "" ? DEFAULT_PRODUCT_NAME : trimmed;
}

/** The bundler `define` entry that writes a product name into the code (./index.ts reads it). */
export function productNameDefine(raw: string | undefined) {
  return { "globalThis.KINHIN_RELAY_PRODUCT_NAME": JSON.stringify(productName(raw)) };
}

/** A product name inside a heading's anchor: the docs' headings carry the deploy's name. */
export function nameSlug(name: string) {
  return name.toLowerCase().replaceAll(" ", "-");
}

/** Splits a product name into the logo's word and its badge (./index.ts exports the deploy's). */
export function lockup(name: string) {
  const [first = "", ...rest] = name.split(/\s+/);

  return { word: first.toLowerCase(), badge: rest.join(" ").toUpperCase() };
}
