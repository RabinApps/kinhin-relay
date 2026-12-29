// Share images (Open Graph cards) and the README hero, drawn with Satori and rasterized with resvg.
// The docs and integration cards render at build time (src/pages/og/); the home card and the README
// hero are written to disk by `pnpm images` (scripts/images.mjs). Paths are relative to apps/site,
// where both run.
import { readFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";
import { COLORS, LOCKUP } from "@kinhin-relay/brand";
import satori from "satori";

const read = (path) => readFileSync(path);

const font = (name, slug, weights) =>
  weights.map((weight) => ({
    name,
    weight,
    data: read(`node_modules/@fontsource/${slug}/files/${slug}-latin-${weight}-normal.woff`),
  }));

const fonts = [
  ...font("Geist", "geist", [400, 500, 600, 700]),
  ...font("Geist Mono", "geist-mono", [400, 500]),
];

const dataUri = (markup) => `data:image/svg+xml;base64,${Buffer.from(markup).toString("base64")}`;

const provider = (id) => dataUri(read(`public/providers/${id}.svg`));

// Some logos are a PNG wrapped in an SVG, which Satori draws blank: use the PNG itself.
const logoOf = (id) =>
  read(`public/providers/${id}.svg`)
    .toString()
    .match(/href="(data:image\/png;base64,[^"]+)"/)?.[1] ?? provider(id);

// A tiny element factory, so the layouts read like markup. Satori lays out every element with
// flexbox, and an element with more than one child needs `display: flex`.
const h = (type, style, ...children) => ({
  type,
  props: {
    style: { display: "flex", boxSizing: "border-box", ...style },
    children: children.flat(),
  },
});

const img = (src, size, style = {}) => ({
  type: "img",
  props: { src, width: size, height: size, style },
});

/** The brand's colors, plus the tints Satori needs as plain values (tokens.css has the same). */
const light = {
  ...COLORS.light,
  accentSoft: "rgba(29, 95, 224, 0.08)",
  accentEdge: "rgba(29, 95, 224, 0.35)",
};

const dark = {
  ...COLORS.dark,
  accentSoft: "rgba(61, 139, 255, 0.12)",
  accentEdge: "rgba(61, 139, 255, 0.4)",
};

/** The page grid (src/styles/tokens.css) behind a card, drawn as one picture. */
const grid = (width, height) => {
  const lines = [
    ...Array.from({ length: Math.floor(width / 56) }, (_, i) => `M${(i + 1) * 56} 0V${height}`),
    ...Array.from({ length: Math.floor(height / 56) }, (_, i) => `M0 ${(i + 1) * 56}H${width}`),
  ].join("");

  return {
    type: "img",
    props: {
      src: dataUri(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><path d="${lines}" stroke="#808aa0" stroke-opacity="0.1" fill="none"/></svg>`,
      ),
      width,
      height,
      style: { position: "absolute", left: 0, top: 0 },
    },
  };
};

const mono = (size, color, weight = 400) => ({
  fontFamily: "Geist Mono",
  fontSize: size,
  fontWeight: weight,
  color,
});

const caps = (c) => ({
  ...mono(14, c.mute, 500),
  letterSpacing: "0.14em",
  textTransform: "uppercase",
});

/** One runner in a runner order: its position, logo and name, with an optional note on the right. */
function lane(c, { n, id, name, note, state }) {
  const on = state === "on";
  const off = state === "off";

  return h(
    "div",
    {
      alignItems: "center",
      gap: 14,
      padding: "13px 18px",
      borderRadius: 10,
      border: `1px solid ${on ? c.accentEdge : c.line}`,
      background: on ? c.accentSoft : off ? "transparent" : c.surface,
      fontSize: 20,
      fontWeight: 500,
      color: off ? c.mute : c.ink,
    },
    h("div", { width: 16, ...mono(15, on ? c.accent : c.mute, 500) }, String(n)),
    img(provider(id), 32, off ? { opacity: 0.6 } : {}),
    h("div", {}, name),
    note
      ? h(
          "div",
          { marginLeft: "auto", fontSize: 15, fontWeight: 600, color: on ? c.accent : c.mute },
          note,
        )
      : [],
  );
}

/** The lockup: the ring, then the product name with its last words in a badge, with an optional word after it. */
const brand = (c, size = 32, suffix) =>
  h(
    "div",
    { alignItems: "center" },
    img(
      dataUri(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="5 5 54 54"><circle cx="32" cy="32" r="24" fill="none" stroke="${c.accent}" stroke-width="5"/></svg>`,
      ),
      Math.round(size * 0.95),
    ),
    h(
      "div",
      {
        marginLeft: size * 0.7,
        color: c.ink,
        fontSize: size,
        fontWeight: 700,
        letterSpacing: "-0.03em",
      },
      LOCKUP.word,
    ),
    LOCKUP.badge &&
      h(
        "div",
        {
          alignItems: "center",
          height: Math.round(size * 1.1),
          marginLeft: size * 0.5,
          padding: `0 ${size * 0.45}px`,
          borderRadius: 999,
          border: `1px solid ${c.accentEdge}`,
          background: c.accentSoft,
          ...mono(size * 0.58, c.accentText, 500),
          letterSpacing: "0.08em",
        },
        LOCKUP.badge,
      ),
    suffix ? h("div", { marginLeft: 16, ...mono(size * 0.62, c.mute) }, suffix) : [],
  );

/** A card's frame: the page color, its grid and the text color. */
const frame = (c, style, ...children) =>
  h(
    "div",
    {
      position: "relative",
      width: 1200,
      height: 630,
      background: c.bg,
      color: c.ink,
      fontFamily: "Geist",
      ...style,
    },
    grid(1200, 630),
    ...children,
  );

const headlineText = (size) => ({
  flexDirection: "column",
  fontSize: size,
  fontWeight: 700,
  lineHeight: 1.12,
  letterSpacing: "-0.05em",
});

/**
 * The landing pages' card: a headline on the left (its `accent` lines in the accent), and on the right a
 * queued job skipping busy machines for the next runner in the order.
 */
function routeCard({ headline, accent, sub, lanes, url, size = 62 }) {
  const c = dark;

  return frame(
    c,
    {
      alignItems: "center",
      gap: 56,
      padding: "0 72px",
    },
    h(
      "div",
      { flexDirection: "column", flex: 1 },
      brand(c),
      h(
        "div",
        {
          flexDirection: "column",
          marginTop: 40,
          ...headlineText(size),
        },
        h("div", {}, headline),
        [accent].flat().map((line) => h("div", { color: c.accent }, line)),
      ),
      h("div", { marginTop: 24, color: c.mute, fontSize: 24, lineHeight: 1.45 }, sub),
    ),
    h(
      "div",
      { flexDirection: "column", gap: 12, width: 500, flexShrink: 0 },
      h(
        "div",
        {
          alignItems: "center",
          gap: 12,
          padding: "14px 18px",
          borderRadius: 10,
          border: `1px solid ${c.line}`,
          background: c.surface,
          ...mono(17, c.mute),
        },
        h("div", { width: 10, height: 10, borderRadius: 5, background: c.idle }),
        h("div", {}, "ci / test"),
        h("div", { marginLeft: "auto", color: c.mute }, "queued"),
      ),
      h("div", { margin: "2px 0 2px 22px", width: 2, height: 18, background: c.accent }),
      h("div", caps(c), "Runner order"),
      lanes.map((l, i) => lane(c, { n: i + 1, ...l })),
    ),
    h("div", { position: "absolute", left: 72, bottom: 44, ...mono(20, c.accentText, 500) }, url),
  );
}

const busyMachines = { id: "machines", name: "Personal runners", note: "Busy", state: "off" };

/** The home page card. */
export function homeCard() {
  return routeCard({
    headline: "One router for",
    accent: "every CI runner.",
    sub: "Run jobs on your own machines and send the rest to hosted runners when they're busy.",
    lanes: [
      busyMachines,
      { id: "blacksmith", name: "Blacksmith", note: "Takes the job", state: "on" },
      { id: "github", name: "GitHub-hosted" },
    ],
    url: "relay.kinhin.dev",
  });
}

/** The landing page's card for the "out of minutes" campaign (SHARE_IMAGES in worker/index.ts). */
export function minutesCard() {
  return routeCard({
    headline: "Out of Actions minutes?",
    accent: "Run CI on your Mac.",
    size: 50,
    sub: "Jobs fall back to GitHub or Blacksmith automatically when your Mac is busy or asleep.",
    lanes: [
      { id: "machines", name: "Your Mac", note: "Takes the job", state: "on" },
      { id: "github", name: "GitHub-hosted" },
      { id: "blacksmith", name: "Blacksmith" },
    ],
    url: "relay.kinhin.dev",
  });
}

/**
 * An integration page's card: your machines first, and this provider when they're busy. The
 * runner order shows it taking the job, with GitHub-hosted runners after it (on GitHub's own card,
 * nothing after it). `url` is the page's address without the scheme.
 */
export function integrationCard({ id, name, url }) {
  const github = id === "github";
  const runner = github ? "GitHub-hosted" : name;

  return routeCard({
    headline: "Personal runners first.",
    accent: [`${name} when`, "they're busy."],
    size: 48,
    sub: `Relay sends each job to your own machines and falls back to ${
      github ? "GitHub-hosted runners" : name
    } on its own. No workflow edits.`,
    lanes: [
      busyMachines,
      { id, name: runner, note: "Takes the job", state: "on" },
      ...(github ? [] : [{ id: "github", name: "GitHub-hosted" }]),
    ],
    url,
  });
}

/**
 * The integrations index card: one workflow's jobs, each on the runner that's best at that kind of
 * job, with the reason in the runner's label. The labels are the brand cards from /integrations
 * (src/lib/strengths.ts holds the same colors). Sized to stay legible in X's ~500px-wide preview.
 */
export function integrationsCard() {
  const c = dark;

  const rows = [
    {
      job: "lint",
      id: "machines",
      name: "Your machines",
      color: "#3d8bff",
      why: "Free on the Mac you have",
    },
    {
      job: "docker build",
      id: "blacksmith",
      name: "Blacksmith",
      color: "#eef046",
      why: "Fastest for Docker builds",
    },
    {
      job: "ios archive",
      id: "groundbox",
      name: "Groundbox",
      color: "#f0905a",
      why: "Cheapest Mac builds",
    },
    // Boat's own brand blue (its logo tile), which is dark, so its text is white.
    {
      job: "unit tests",
      id: "boat",
      name: "Boat",
      color: "#263fa9",
      ink: "#fff",
      why: "45× the builds per dollar",
    },
    { job: "arm64 tests", id: "depot", name: "Depot", why: "Top scores on Arm" },
  ];

  const check = `data:image/svg+xml;base64,${Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="#04060b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  ).toString("base64")}`;

  // A runner's label: its brand color, logo on a dark chip (as .brand-card does), name and reason.
  const label = ({ id, name, color, ink, why }) =>
    h(
      "div",
      {
        alignItems: "center",
        gap: 12,
        width: 350,
        height: 72,
        padding: "0 14px 0 11px",
        borderRadius: 12,
        background: color ?? "#000",
        color: ink ?? (color ? "#0b0f14" : "#fff"),
        border: `1px solid ${color ? "transparent" : "rgba(255, 255, 255, 0.22)"}`,
      },
      h(
        "div",
        {
          width: 40,
          height: 40,
          borderRadius: 10,
          background: "#0b0f14",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        },
        img(logoOf(id), 34),
      ),
      h(
        "div",
        { flexDirection: "column" },
        h("div", { fontSize: 23, fontWeight: 700, letterSpacing: "-0.01em" }, name),
        h("div", { fontSize: 19, fontWeight: 600, opacity: 0.82 }, why),
      ),
    );

  const row = (r, i) =>
    h(
      "div",
      { alignItems: "center", gap: 14, height: 88, borderTop: i ? `1px solid ${c.line}` : "none" },
      h(
        "div",
        {
          width: 24,
          height: 24,
          borderRadius: 12,
          background: c.pass,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        },
        img(check, 18),
      ),
      h("div", { flex: 1, ...mono(22, c.ink, 500) }, r.job),
      label(r),
    );

  return frame(
    c,
    {
      alignItems: "center",
      gap: 40,
      padding: "0 44px 0 64px",
    },
    h(
      "div",
      { flexDirection: "column", flex: 1 },
      brand(c),
      h(
        "div",
        {
          flexDirection: "column",
          marginTop: 34,
          ...headlineText(60),
        },
        h("div", {}, "Send each job"),
        h("div", {}, "to the runner"),
        h("div", { color: c.accent }, "that's best at it."),
      ),
      h(
        "div",
        { marginTop: 22, color: c.mute, fontSize: 25, lineHeight: 1.4 },
        "20+ runner clouds and your own machines, behind one CI router.",
      ),
    ),
    h(
      "div",
      {
        flexDirection: "column",
        width: 620,
        flexShrink: 0,
        padding: "12px 22px 4px",
        borderRadius: 16,
        border: `1px solid ${c.line}`,
        background: c.surface,
      },
      rows.map(row),
    ),
  );
}

/**
 * The share image for the dashboard's public Evaluate page (relay.kinhin.dev/evaluate/<id>),
 * drawn at build time as /og/evaluate/<id>.png. "Benchmark your CI on <provider>", the provider in
 * a pill of its own brand colours, beside a card like the dashboard's Performance views: a
 * workflow's runs on GitHub over two weeks with the provider's evaluation runs under them, then
 * both runners' run time (range and median) and cost per run. `runs` holds the two sample runs'
 * times (illustrative) and costs at today's list prices (src/lib/evaluate.ts), the provider's null
 * without a price list.
 */
export function evaluateCard({ id, name, url, runs }) {
  const c = dark;
  const today = c.mute;
  const them = c.accent;
  const fixed = (src, size) => img(src, size, { flexShrink: 0 });

  return frame(
    c,
    {
      alignItems: "center",
      gap: 44,
      padding: "0 64px",
    },
    h(
      "div",
      { flexDirection: "column", flex: 1 },
      brand(c),
      h(
        "div",
        {
          flexDirection: "column",
          gap: 12,
          marginTop: 40,
          ...headlineText(56),
        },
        h("div", {}, "Benchmark your CI"),
        h("div", { alignItems: "center", gap: 16 }, h("div", {}, "on"), brandPill(c, id, name, 56)),
      ),
      h(
        "div",
        { marginTop: 26, color: c.mute, fontSize: 24, lineHeight: 1.45 },
        `See how your own workflows run on ${name}, in time and cost, next to the runners you use today. Nothing in your repo changes.`,
      ),
    ),
    h(
      "div",
      {
        flexDirection: "column",
        gap: 10,
        width: 500,
        flexShrink: 0,
        padding: "18px 24px 8px",
        borderRadius: 12,
        border: `1px solid ${c.line}`,
        background: c.surface,
      },
      h(
        "div",
        { alignItems: "center" },
        h("div", { fontSize: 18, fontWeight: 700 }, "ci / test"),
        h(
          "div",
          { marginLeft: "auto", gap: 18, alignItems: "center", ...mono(14, c.mute) },
          h(
            "div",
            { alignItems: "center", gap: 7 },
            h("div", { width: 16, height: 3, background: today }),
            "ubuntu-latest",
          ),
          h(
            "div",
            { alignItems: "center", gap: 7 },
            h("div", { width: 12, height: 12, borderRadius: 6, border: `2.5px solid ${them}` }),
            `${name} evaluation`,
          ),
        ),
      ),
      runsChart(c, { width: 450, height: 190, today, them }),
      h(
        "div",
        { flexDirection: "column", marginTop: 4 },
        rangeRow(c, fixed, {
          logo: logoOf(id),
          label: name,
          tag: "evaluation",
          time: clock(runs.provider.ms),
          timeChange: change(runs.today.ms, runs.provider.ms),
          range: [0.3, 0.4, 0.33],
          tone: them,
          cost: usd(runs.provider.usd),
          costChange: change(runs.today.usd, runs.provider.usd),
        }),
        rangeRow(c, fixed, {
          logo: provider("github"),
          label: "ubuntu-latest",
          tag: "today",
          time: clock(runs.today.ms),
          timeChange: null,
          range: [0.6, 0.86, 0.69],
          tone: today,
          cost: usd(runs.today.usd),
          costChange: null,
        }),
      ),
    ),
    h("div", { position: "absolute", left: 64, bottom: 40, ...mono(18, c.accentText, 500) }, url),
  );
}

/**
 * A provider's name in a pill of its brand colours: the logo tile's fill behind, the mark's colour
 * for the text, and the mark without its tile, so a dark brand's tile outline doesn't double up with
 * the pill's. Dark fills get an outline of their own to stand off the background.
 */
function brandPill(c, id, name, size) {
  const source = read(`public/providers/${id}.svg`).toString();
  const tile = source.match(/<rect[^>]*\/>/)?.[0];
  const bgFill = tile?.match(/fill="(#[0-9a-fA-F]{3,6})"/)?.[1];
  // The mark's colour: its first plain fill or stroke once the tile is gone.
  const mark = tile ? source.replace(tile, "") : source;
  const markInk = mark.match(/(?:fill|stroke)="(#[0-9a-fA-F]{3,6})"/)?.[1];
  // A tile with a plain fill and a mark in one colour, or else a neutral pill with the whole logo.
  const branded = Boolean(bgFill && markInk);
  const bg = branded ? bgFill : c.surface;
  const ink = branded ? markInk : c.ink;

  const logo = branded
    ? `data:image/svg+xml;base64,${Buffer.from(mark).toString("base64")}`
    : logoOf(id);

  const outline = luminance(bg) < 0.12 ? { border: "2px solid #3a414c" } : {};

  return h(
    "div",
    {
      alignItems: "center",
      gap: Math.round(size * 0.12),
      padding: `${Math.round(size * 0.06)}px ${Math.round(size * 0.42)}px ${Math.round(size * 0.06)}px ${Math.round(size * 0.14)}px`,
      borderRadius: 999,
      background: bg,
      color: ink,
      letterSpacing: "-0.035em",
      ...outline,
    },
    img(logo, Math.round(size * (branded ? 0.95 : 0.8)), { flexShrink: 0 }),
    h("div", { marginTop: -Math.round(size * 0.06) }, name),
  );
}

function luminance(color) {
  const hex =
    color.length === 4
      ? color
          .slice(1)
          .split("")
          .map((d) => d + d)
          .join("")
      : color.slice(1);

  return [0.2126, 0.7152, 0.0722].reduce(
    (sum, weight, i) => sum + weight * (parseInt(hex.slice(i * 2, i * 2 + 2), 16) / 255),
    0,
  );
}

/**
 * Two weeks of a workflow's runs on GitHub (a dot per run, a line through each day's median) and
 * the provider's evaluation runs as rings with a dashed median, like Performance's workflow chart.
 * Drawn as one SVG, with the axis labels laid over it as text.
 */
function runsChart(c, { width, height, today, them }) {
  const max = 6;
  const days = 14;
  const left = 34;
  const bottom = 22;
  const x = (day) => left + (day / (days - 1)) * (width - left - 6);
  const y = (min) => 6 + (1 - min / max) * (height - bottom - 6);
  // A fixed seed, so every provider's card shows the same history.
  let seed = 7;
  const noise = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;

  const medians = Array.from(
    { length: days },
    (_, day) => 3.4 + noise() * 0.7 + (day === 6 ? 1.1 : day === 7 ? 0.5 : 0),
  );

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`;

  for (const min of [0, 2, 4, 6])
    svg += `<line x1="${left}" x2="${width - 6}" y1="${y(min)}" y2="${y(min)}" stroke="${c.line}"/>`;
  medians.forEach((min, day) => {
    for (let run = 0; run < 2; run++)
      svg += `<circle cx="${x(day) + noise() * 14}" cy="${y(min + noise() * 0.8)}" r="2.5" fill="${today}" opacity="0.35"/>`;
  });
  svg += `<polyline points="${medians.map((min, day) => `${x(day)},${y(min)}`).join(" ")}" fill="none" stroke="${today}" stroke-width="2.5"/>`;
  medians.forEach((min, day) => {
    svg += `<circle cx="${x(day)}" cy="${y(min)}" r="3.5" fill="${today}"/>`;
  });
  [2.6, 2.05, 1.95, 2.1, 2.0].forEach((min, run) => {
    svg += `<circle cx="${x(10.6) + run * 9}" cy="${y(min)}" r="6" fill="none" stroke="${them}" stroke-width="2.5"/>`;
  });
  svg += `<line x1="${x(10.4)}" x2="${x(13)}" y1="${y(2.05)}" y2="${y(2.05)}" stroke="${them}" stroke-width="2" stroke-dasharray="5 4"/></svg>`;

  return h(
    "div",
    { position: "relative", width, height },
    {
      type: "img",
      props: {
        src: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
        width,
        height,
        style: { position: "absolute", left: 0, top: 0 },
      },
    },
    [0, 2, 4, 6].map((min) =>
      h(
        "div",
        { position: "absolute", left: 0, top: y(min) - 8, ...mono(11, c.mute) },
        `${min}:00`,
      ),
    ),
    ["Nov 9", "Nov 13", "Nov 17", "Nov 21"].map((label, i) =>
      h(
        "div",
        { position: "absolute", left: x(i * 4) - 16, top: height - 16, ...mono(11, c.mute) },
        label,
      ),
    ),
  );
}

const clock = (ms) =>
  `${Math.floor(ms / 60_000)}:${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}`;

/** Dollars to the cent, or a tenth of a cent under a dime, as the dashboard's evaluation shows them. */
const usd = (value) =>
  value === null ? "—" : `$${value.toFixed(value > 0 && value < 0.1 ? 3 : 2)}`;

/** The percent change from today, or null when either side is unknown or they're the same. */
function change(from, to) {
  if (!from || to === null) return null;
  const pct = Math.round(((to - from) / from) * 100);

  return pct === 0 ? null : pct;
}

const arrow = (color, up) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><polygon points="${up ? "0,9 10,9 5,1" : "0,1 10,1 5,9"}" fill="${color}"/></svg>`).toString("base64")}`;

/** A change against today, as Performance's tables show one: green and down, or red and up. */
function drop(c, pct, size) {
  const color = pct < 0 ? c.pass : c.fail;

  return h(
    "div",
    { alignItems: "center", gap: 5, ...mono(size, color) },
    img(arrow(color, pct > 0), Math.round(size * 0.7), { flexShrink: 0 }),
    `${Math.abs(pct)}%`,
  );
}

/** One runner as a row of Performance's Runners table: run time with its range and median, and cost. */
function rangeRow(c, fixed, { logo, label, tag, time, timeChange, range, tone, cost, costChange }) {
  const track = 96;
  const [low, high, median] = range;

  return h(
    "div",
    { alignItems: "center", gap: 12, padding: "15px 0", borderTop: `1px solid ${c.line}` },
    fixed(logo, 26),
    h(
      "div",
      { width: 144, flexDirection: "column" },
      h("div", { fontSize: 18, fontWeight: 600, whiteSpace: "nowrap" }, label),
      h("div", mono(12, c.mute), tag),
    ),
    h("div", { width: 52, ...mono(18, c.ink, 500) }, time),
    h("div", { width: 62 }, timeChange === null ? [] : drop(c, timeChange, 14)),
    h(
      "div",
      { position: "relative", width: track, height: 10, borderRadius: 5, background: c.surface2 },
      h("div", {
        position: "absolute",
        left: low * track,
        width: (high - low) * track,
        height: 10,
        borderRadius: 5,
        background: tone,
        opacity: 0.45,
      }),
      h("div", {
        position: "absolute",
        left: median * track - 1.5,
        top: -5,
        width: 3,
        height: 20,
        borderRadius: 2,
        background: tone,
      }),
    ),
    h(
      "div",
      { marginLeft: "auto", flexDirection: "column", alignItems: "flex-end" },
      h("div", mono(17, c.ink), cost),
      costChange === null ? [] : drop(c, costChange, 13),
    ),
  );
}

/** A docs page's card: its sidebar section, title, description and address. */
export function docsCard({ section, title, description, url }) {
  const c = dark;

  return frame(
    c,
    {
      flexDirection: "column",
      justifyContent: "space-between",
      padding: "52px 72px 48px",
      background: c.bg,
      color: c.ink,
      fontFamily: "Geist",
    },
    brand(c, 32, "/ docs"),
    h(
      "div",
      { flexDirection: "column" },
      section ? h("div", mono(22, c.accentText, 500), `// ${section.toUpperCase()}`) : [],
      h(
        "div",
        {
          marginTop: 10,
          fontSize: title.length > 28 ? 64 : 80,
          fontWeight: 700,
          lineHeight: 1.08,
          letterSpacing: "-0.055em",
        },
        title,
      ),
      description
        ? h(
            "div",
            {
              marginTop: 18,
              maxWidth: 960,
              color: c.mute,
              fontSize: 30,
              lineHeight: 1.35,
              lineClamp: 2,
            },
            description,
          )
        : [],
    ),
    h(
      "div",
      { paddingTop: 24, borderTop: `1px solid ${c.line}`, ...mono(20, c.accentText, 500) },
      url,
    ),
  );
}

/** The README hero: jobs going through Relay to a runner order, in either theme. */
export function readmeHero(theme) {
  const c = theme === "dark" ? dark : light;

  const job = (name) =>
    h(
      "div",
      {
        padding: "13px 16px",
        borderRadius: 10,
        border: `1px solid ${c.line}`,
        background: c.surface,
        ...mono(17, c.ink),
      },
      name,
    );

  const wire = h("div", { flexGrow: 1, height: 2, margin: "0 20px", background: c.accent });

  return h(
    "div",
    {
      width: 1280,
      height: 480,
      alignItems: "center",
      padding: "0 72px",
      borderRadius: 24,
      border: `1px solid ${c.line}`,
      background: c.bg,
      color: c.ink,
      fontFamily: "Geist",
    },
    h(
      "div",
      { flexDirection: "column", gap: 12, width: 290, flexShrink: 0 },
      h("div", { ...caps(c), marginBottom: 2 }, "GitHub Actions"),
      job("ci / test"),
      job("ci / lint"),
      job("release / build"),
    ),
    wire,
    h(
      "div",
      { flexDirection: "column", alignItems: "center", gap: 10, width: 170, flexShrink: 0 },
      img(
        dataUri(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="24" fill="none" stroke="${c.accent}" stroke-width="5"/></svg>`,
        ),
        84,
      ),
      h("div", { fontSize: 22, fontWeight: 700 }, "Relay"),
    ),
    wire,
    h(
      "div",
      { flexDirection: "column", gap: 10, width: 400, flexShrink: 0 },
      h("div", { ...caps(c), marginBottom: 4 }, "Your runner order"),
      lane(c, { n: 1, id: "machines", name: "Personal runners", state: "on" }),
      lane(c, { n: 2, id: "self-hosted", name: "Self-hosted runners" }),
      lane(c, { n: 3, id: "blacksmith", name: "Blacksmith" }),
      lane(c, { n: 4, id: "github", name: "GitHub-hosted" }),
    ),
  );
}

/** Renders an element to PNG bytes. `scale` draws it at that multiple of its CSS size. */
export async function renderPng(element, scale = 1) {
  const { width, height } = element.props.style;
  const markup = await satori(element, { width, height, fonts });

  const png = new Resvg(markup, { fitTo: { mode: "width", value: width * scale } })
    .render()
    .asPng();

  // A plain Uint8Array rather than a Node Buffer, so a Response takes it as a body.
  return new Uint8Array(png);
}
