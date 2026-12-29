// @ts-check
/*
 * The docs are written with the default product name, "Kinhin Relay". A deploy that sets another
 * one (KINHIN_RELAY_PRODUCT_NAME, packages/brand) shows it instead: productNamePlugin changes the
 * text of each rendered page, and withProductNames (src/lib/changelog.ts) its frontmatter and the
 * Markdown copies agents read. "Kinhin Relay for Mac" is that app's own name, so it stays, and so
 * does the app's page. Astro caches rendered pages in node_modules/.astro and doesn't notice a new
 * name, so delete that folder after changing it locally.
 */

import { DEFAULT_PRODUCT_NAME } from "@kinhin-relay/brand/define";

const NAME = /Kinhin Relay(?! for Mac)/g;

/** Pages that keep the default name throughout. */
const KEEP = ["docs/get-started/mac-app"];

/**
 * A docs page's text with the deploy's product name.
 * @param {string} text
 * @param {string} name
 */
export function withProductName(text, name) {
  return name === DEFAULT_PRODUCT_NAME ? text : text.replace(NAME, name);
}

/** Fenced code blocks and code spans, which quote names exactly as written. */
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;

/**
 * A page's Markdown with the deploy's product name, outside code.
 * @param {string} markdown
 * @param {string} name
 */
export function markdownWithProductName(markdown, name) {
  return markdown
    .split(CODE)
    .map((part, index) => (index % 2 === 1 ? part : withProductName(part, name)))
    .join("");
}

/**
 * Whether a page, by its docs id or file path, keeps the default name.
 * @param {string} page
 */
export function keepsDefaultName(page) {
  return KEEP.some((id) => page === id || page.includes(`/${id}.`));
}

/**
 * The Markdown plugin (Sätteri, Astro's Markdown processor), for .md and .mdx pages alike.
 * @param {string} name
 */
export function productNamePlugin(name) {
  /** @param {{ fileURL: URL | undefined }} context */
  return ({ fileURL }) =>
    name !== DEFAULT_PRODUCT_NAME &&
    !keepsDefaultName(fileURL?.pathname ?? "") && {
      name: "product-name",
      /**
       * @param {{ value: string }} node
       * @param {{ setProperty: (node: { value: string }, key: "value", value: string) => void }} context
       */
      text(node, context) {
        context.setProperty(node, "value", withProductName(node.value, name));
      },
    };
}
