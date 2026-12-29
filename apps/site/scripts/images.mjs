// Writes the README hero in both themes (.github/readme/). Run `nub run images` from apps/site after
// changing src/lib/share-images.mjs. The site's share images are drawn at build time (src/pages/og/).
import { mkdirSync, writeFileSync } from "node:fs";
import { readmeHero, renderPng } from "../src/lib/share-images.mjs";

const readme = "../../.github/readme";

mkdirSync(readme, { recursive: true });

const files = [
  [`${readme}/hero-light.png`, readmeHero("light"), 2],
  [`${readme}/hero-dark.png`, readmeHero("dark"), 2],
];

for (const [path, element, scale] of files) {
  writeFileSync(path, await renderPng(element, scale));
  console.log(`wrote ${path}`);
}
