import { DEFAULT_PRODUCT_NAME } from "./define.ts";

// The product name people read in the dashboard, emails, check runs, the site and the docs. A deploy
// sets it with KINHIN_RELAY_PRODUCT_NAME, which the bundlers write into the code at build time in
// place of globalThis.KINHIN_RELAY_PRODUCT_NAME (./define.ts). Tests get the default.
declare global {
  var KINHIN_RELAY_PRODUCT_NAME: string | undefined;
}

/** The product name, such as "Kinhin Relay". */
export const PRODUCT_NAME: string = globalThis.KINHIN_RELAY_PRODUCT_NAME ?? DEFAULT_PRODUCT_NAME;

/** The lowercase wordmark beside the logo, such as "kinhin-relay". */
export const PRODUCT_WORDMARK: string = PRODUCT_NAME.toLowerCase().replaceAll(" ", "-");
