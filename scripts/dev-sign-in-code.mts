// Prints the newest email sign-in code from `nub run dev` (apps/api/src/auth/local-sign-in.ts).
// Alchemy writes the Workers' output to packages/infra/.alchemy/log rather than the terminal.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "../packages/infra/.alchemy/log");
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".ndjson"))
  .toSorted();
const lines = files.flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"));
const latest = lines.findLast((line) => line.includes("auth.local_sign_in_code"));
const code = latest?.match(/\\"otp\\":\\"(\d+)\\"/)?.[1];
const email = latest?.match(/\\"email\\":\\"([^\\]+)\\"/)?.[1];

console.log(
  code ? `${code} (for ${email})` : "No sign-in code yet. Ask for one on the login page first.",
);
