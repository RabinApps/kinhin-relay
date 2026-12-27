// What a deploy and `alchemy dev` run to build the site (packages/infra/src/stack.ts). Alchemy runs
// one program without a shell, so the choice between building and not lives here.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const site = fileURLToPath(new URL("..", import.meta.url));

// The alchemy.new archive ships the site built, and its deploy has no package manager.
if (!existsSync(new URL("../.prebuilt", import.meta.url))) {
  const { status, error } = spawnSync("nub", ["run", "build"], { cwd: site, stdio: "inherit" });

  if (error) throw error;
  process.exitCode = status ?? 1;
}
