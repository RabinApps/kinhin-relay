import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { machineContract } from "./index.ts";

const vendored = new URL("../../machine-contract.json", import.meta.url);

test("machine-contract.json is up to date (nub run machine-contract)", () => {
  expect(JSON.parse(readFileSync(vendored, "utf8"))).toEqual(machineContract());
});
