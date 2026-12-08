import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// `alchemy dev` (packages/infra) runs this with the Cloudflare plugin and the Worker in
// worker/index.ts, which sends /api and the other back-end paths to their Workers, as deployed.
export default defineConfig(() => {
  return {
    plugins: [
      // Must run before the React plugin.
      tanstackRouter({ target: "react", autoCodeSplitting: true }),
      react(),
      tailwindcss(),
    ],
    // The site shares the host and has its own /assets, so the dashboard's build output lives
    // under /_app (DASHBOARD_ASSETS in worker/index.ts).
    build: { assetsDir: "_app" },
    resolve: {
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    },
  };
});
