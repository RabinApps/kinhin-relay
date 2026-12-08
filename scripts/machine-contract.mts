// Writes the machine contract (packages/machine-protocol/src/contract) to
// packages/machine-protocol/machine-contract.json, the copy machine clients vendor. Run it after
// changing the contract; its test fails while the file is out of date.
import { writeFileSync } from "node:fs";
import { machineContract } from "../packages/machine-protocol/src/contract/index.ts";

const path = new URL("../packages/machine-protocol/machine-contract.json", import.meta.url);

writeFileSync(path, `${JSON.stringify(machineContract(), null, 2)}\n`);
console.log(`Wrote ${path.pathname}`);
