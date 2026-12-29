// @ts-check
import { satteri } from "@astrojs/markdown-satteri";
import sitemap from "@astrojs/sitemap";
import starlight from "@astrojs/starlight";
import { productName, productNameDefine } from "@kinhin-relay/brand/define";
import { defineConfig } from "astro/config";
import { lastModified } from "./scripts/lastmod.mjs";
import { productNamePlugin } from "./src/lib/product-name.mjs";
import { SIDEBAR } from "./src/lib/sidebar.mjs";

const lastmod = lastModified();

// The deploy's product name (packages/brand): written into the pages' code, and into the docs' text.
const name = productName(process.env.KINHIN_RELAY_PRODUCT_NAME);

export default defineConfig({
  // One site: the landing pages (src/pages/*.astro) at /, the docs at /docs/. The canonical and
  // share-image tags need an absolute origin; SITE_URL overrides it for preview builds.
  site: process.env.SITE_URL ?? "https://relay.kinhin.dev",
  // Keep the landing HTML's whitespace as written. Astro's default compression drops the line break
  // between text and an inline link wrapped onto its own line ("Or<a>copy one line</a>into").
  compressHTML: false,
  // There is no base: Starlight serves docs from src/content/docs/docs/, so they land at /docs.
  // URLs have no trailing slash. Pages still build to <path>/index.html; the asset server serves
  // them at <path> and redirects <path>/ there (html_handling in packages/infra/src/stack.ts).
  trailingSlash: "never",
  // /docs has no page of its own: send it to the first one, so header and app links can say /docs.
  redirects: {
    "/docs": "/docs/get-started/overview",
    "/changelog": "/docs/changelog",
    "/docs/runners/blacksmith": "/docs/runners/hosted",
    "/docs/contribute/for-providers": "/docs/providers/get-listed",
    "/docs/contribute/add-provider": "/docs/providers/get-listed",
    "/docs/contribute/publish-prices": "/docs/providers/publish-prices",
  },
  // Fetch a page when its link is hovered or focused, so moving between docs pages is near instant.
  prefetch: { prefetchAll: true },
  vite: { define: productNameDefine(process.env.KINHIN_RELAY_PRODUCT_NAME) },
  markdown: { processor: satteri({ mdastPlugins: [productNamePlugin(name)] }) },
  integrations: [
    // Starlight would add a bare sitemap on its own; this one adds each page's last change date.
    // It lists every built page (redirects and the 404 page excluded), so new pages need no edits.
    // robots.txt (src/pages/robots.txt.ts) points crawlers at it.
    sitemap({
      serialize: (item) => ({ ...item, lastmod: lastmod(item.url) }),
    }),
    starlight({
      title: name,
      favicon: "/favicon.png",
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/RabinApps/kinhin-relay" },
      ],
      customCss: [
        // Landing tokens (and its fonts) and the shared header, then the Starlight theme.
        "./src/styles/tokens.css",
        "./src/styles/header.css",
        "./src/styles/theme.css",
        "./src/styles/transitions.css",
      ],
      // Sidebar order lives in src/lib/sidebar.mjs, shared with llms.txt and llms-full.txt.
      sidebar: SIDEBAR,
      // Put the code block styles inline in each page. By default they're a separate stylesheet
      // linked from the first code block, in the body, so a page change paints the header first
      // and the rest only once that file arrives: on pages with code, the docs blinked.
      // Code is on the site's dark panel in both themes, so one theme covers both.
      expressiveCode: {
        emitExternalStylesheet: false,
        themes: ["starlight-dark"],
        defaultProps: { overridesByLang: { "sh,bash": { frame: "none" } } },
        styleOverrides: {
          borderRadius: "12px",
          borderColor: "var(--line)",
          codeBackground: "var(--code)",
          codeFontSize: "0.84375rem",
          codePaddingBlock: "1rem",
          codePaddingInline: "1.0625rem",
          frames: {
            frameBoxShadowCssValue: "none",
            terminalBackground: "var(--code)",
            terminalTitlebarBackground: "var(--code)",
            terminalTitlebarBorderBottomColor: "var(--code-line)",
            editorBackground: "var(--code)",
            editorTabBarBackground: "var(--code)",
            editorTabBarBorderColor: "var(--code-line)",
            editorTabBarBorderBottomColor: "var(--code-line)",
            editorActiveTabBackground: "var(--code)",
            editorActiveTabIndicatorTopColor: "transparent",
            editorActiveTabIndicatorBottomColor: "var(--code-accent)",
          },
        },
      },
      // Flat sidebar with collapsible groups, and the page title with its description under it.
      components: {
        Sidebar: "./src/components/Sidebar.astro",
        PageTitle: "./src/components/PageTitle.astro",
        Head: "./src/components/Head.astro",
        Header: "./src/components/Header.astro",
        ThemeSelect: "./src/components/ThemeSelect.astro",
        ThemeProvider: "./src/components/ThemeProvider.astro",
        Pagination: "./src/components/Pagination.astro",
        MobileTableOfContents: "./src/components/MobileTableOfContents.astro",
        TwoColumnContent: "./src/components/TwoColumnContent.astro",
      },
    }),
  ],
});
