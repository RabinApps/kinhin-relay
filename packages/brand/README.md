# @kinhin-relay/brand

The product name, colors, fonts and logo that the dashboard ([`apps/web`](../../apps/web)), the site ([`apps/site`](../../apps/site)) and the emails ([`packages/email`](../email)) share.

- **`PRODUCT_NAME`** and **`COLORS`** (`src/index.ts`): for code that can't read CSS, such as emails, share images and canvas charts.
- **`tokens.css`**: the same colors as `--brand-*` variables, for both themes.
- **`fonts.css`**: Geist and Geist Mono.
- **`assets/`**: `mark.svg` is the ring. `app-icon.svg` is the ring on a dark tile, which the favicons and the Mac app icon are drawn from.

## Which color to use

| Color    | Use it for                                          |
| -------- | --------------------------------------------------- |
| `accent` | The brand, primary actions, links, and running jobs |
| `pass`   | Jobs that passed, and runners that are online       |
| `warn`   | Anything that needs attention                       |
| `fail`   | Jobs that failed, and destructive actions           |

Each of `accent`, `pass` and `warn` also has a `-soft` fill and an `-edge` border. Use `accent-text` when the accent is text.

The colors come from [kinhin's website](https://github.com/RabinApps/kinhin/blob/develop/website/src/app/globals.css). `tokens.css` names the commit they were copied from.
