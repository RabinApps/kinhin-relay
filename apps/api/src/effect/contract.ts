import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { machineContract } from "@kinhin-relay/machine-protocol/contract";
import { KinhinRelayApi } from "./api.ts";

// The document only changes with a deploy, so it's built once per isolate.
const contract = machineContract();

const answer = HttpServerResponse.jsonUnsafe(contract, {
  headers: {
    // Kinhin and other clients read it from anywhere, and it's the same for everyone.
    "access-control-allow-origin": "*",
    "cache-control": "public, max-age=300",
  },
});

export const ContractLive = HttpApiBuilder.group(KinhinRelayApi, "contract", (handlers) =>
  handlers.handle("get", () => Effect.succeed(answer)),
);
