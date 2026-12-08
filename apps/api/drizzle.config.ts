import { defineConfig } from "drizzle-kit";

// Only generates SQL into ./migrations, one folder per migration named by its timestamp, so
// migrations written on parallel branches don't collide. Alchemy applies them on deploy and in
// `alchemy dev` (packages/infra).
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
});
