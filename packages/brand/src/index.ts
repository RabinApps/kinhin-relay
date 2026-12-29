import { DEFAULT_PRODUCT_NAME, lockup } from "./define.ts";

// The product name people read in the dashboard, emails, check runs, the site and the docs. A deploy
// sets it with KINHIN_RELAY_PRODUCT_NAME, which the bundlers write into the code at build time in
// place of globalThis.KINHIN_RELAY_PRODUCT_NAME (./define.ts). Tests get the default.
declare global {
  var KINHIN_RELAY_PRODUCT_NAME: string | undefined;
}

/** The product name, such as "Kinhin Relay". */
export const PRODUCT_NAME: string = globalThis.KINHIN_RELAY_PRODUCT_NAME ?? DEFAULT_PRODUCT_NAME;

/**
 * The name as the logo shows it: the first word in lowercase beside the ring, and the rest in a badge.
 * "Kinhin Relay" is "kinhin" with RELAY in the badge. A one-word name has an empty badge.
 */
export const LOCKUP = lockup(PRODUCT_NAME);

/**
 * The colors, for code that can't read tokens.css: emails, share images and canvas charts. The values
 * match tokens.css, so change a color in both.
 */
export type BrandColors = {
  /** Page background. */
  bg: string;
  /** Sunken background: wells and code. */
  bgDeep: string;
  /** Cards. */
  surface: string;
  /** Controls and hovered rows on a card. */
  surface2: string;
  line: string;
  lineSoft: string;
  /** Headings and body text. */
  ink: string;
  ink2: string;
  /** Secondary text. */
  mute: string;
  /** Marks for something switched off. Too faint for text. */
  idle: string;
  /** Brand, primary actions, links and running jobs. */
  accent: string;
  accentHover: string;
  /** Text on an accent fill. */
  accentInk: string;
  /** Accent as text. */
  accentText: string;
  /** Passed, online. */
  pass: string;
  /** Needs attention. */
  warn: string;
  /** Text on a warn fill. */
  warnInk: string;
  /** Failed. */
  fail: string;
};

export const COLORS: Record<"dark" | "light", BrandColors> = {
  dark: {
    bg: "#05060a",
    bgDeep: "#070910",
    surface: "#0d1019",
    surface2: "#161b28",
    line: "#1f2433",
    lineSoft: "#161a26",
    ink: "#eaeef6",
    ink2: "#b9c1d3",
    mute: "#8b93a7",
    idle: "#4d566b",
    accent: "#3d8bff",
    accentHover: "#5c9dff",
    accentInk: "#04060b",
    accentText: "#3d8bff",
    pass: "#30d158",
    warn: "#ff9f0a",
    warnInk: "#1b1303",
    fail: "#ff6961",
  },
  light: {
    bg: "#f6f7fb",
    bgDeep: "#eef0f7",
    surface: "#ffffff",
    surface2: "#edf0f7",
    line: "#d9dde7",
    lineSoft: "#e6e9f1",
    ink: "#0b0e14",
    ink2: "#2e3545",
    mute: "#4b5366",
    idle: "#a0a8b8",
    accent: "#1d5fe0",
    accentHover: "#1850c8",
    accentInk: "#ffffff",
    accentText: "#1850c8",
    pass: "#1f7a35",
    warn: "#b34700",
    warnInk: "#ffffff",
    fail: "#c70014",
  },
};
