# The site's design

The site and docs at relay.kinhin.dev use the kinhin brand, which `@kinhin-relay/brand` holds: colors, fonts and the logo. `src/styles/tokens.css` maps the brand's `--brand-*` variables to the short names the site's stylesheets use. Change a color in the brand package, so that the dashboard changes with it.

## Color

Light is the default theme, and `data-theme="dark"` on `<html>` turns on the dark one. Pick a color by what it means:

| Variable                          | Use it for                                                           |
| --------------------------------- | -------------------------------------------------------------------- |
| `--accent`                        | the logo, main buttons, focus rings, running jobs and the live route |
| `--accent-text`                   | links and small text in the brand color                              |
| `--accent-soft`, `--accent-edge`  | the fill and border of a selected or highlighted item                |
| `--pass`, `--pass-soft`           | passed jobs and online machines                                      |
| `--warn`                          | anything that needs attention                                        |
| `--fail`                          | failed jobs and removed lines                                        |
| `--bg`, `--raised`, `--raised-2`  | the page, a card, and a control or hover state on a card             |
| `--ink`, `--ink-2`, `--mute`      | headings, body text, and secondary text                              |
| `--line`, `--line-soft`, `--idle` | borders, dividers, and marks with no state                           |
| `--code*`                         | code and commands, which sit on a dark panel in both themes          |

Keep text at a contrast of 4.5:1 or more in both themes. `--idle` is too faint for text.

## Type

Geist sets headings, body text and buttons. Geist Mono sets code, commands, the header's links, and the small uppercase labels above a heading or a list. Headings are bold with tight letter spacing (about -0.04em).

## Surfaces

Fills are flat, with no gradients or glows. Cards have a 1px border and a 12px radius, and buttons and inputs have an 8px radius. Only menus cast a shadow. Marketing pages draw a faint 56px grid behind the page.

## Logo

`BrandSymbol.astro` draws the lockup: a blue ring, then the product name with its last words in a pill. "Kinhin Relay" shows as "kinhin" and RELAY. The ring alone stands for the relay in diagrams. `public/favicon.png` and `public/apple-touch-icon.png` are drawn from `packages/brand/assets/app-icon.svg`.

## Share images

`src/lib/share-images.mjs` draws share images with the same colors, fonts, grid and lockup, always in the dark theme.
