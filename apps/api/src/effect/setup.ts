import { HttpApiBuilder } from "effect/http-api";
import { setupRoutes } from "../routes/setup.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// The first-run page of a deploy with no GitHub App. The handlers in src/routes/setup.ts hold the flow.

export const SetupLive = HttpApiBuilder.group(KinhinRelayApi, "setup", (handlers) =>
  handlers
    .handle("status", fromRoute("setup.status", setupRoutes.status))
    .handle("githubApp", fromRoute("setup.githubApp", setupRoutes.githubApp))
    .handle(
      "githubAppCallback",
      fromRoute("setup.githubAppCallback", setupRoutes.githubAppCallback),
    ),
);
