import { HttpApiBuilder } from "effect/http-api";
import { forgeConnectionRoutes } from "../forges/connection-routes.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Settings → Git servers: the workspace's Gitea, Forgejo and GitLab connections. The handlers are
// in src/forges/connection-routes.ts.

export const ForgesLive = HttpApiBuilder.group(KinhinRelayApi, "forges", (handlers) =>
  handlers
    .handle("connections", fromRoute("forges.connections", forgeConnectionRoutes.list))
    .handle("connect", fromRoute("forges.connect", forgeConnectionRoutes.connect))
    .handle("check", fromRoute("forges.check", forgeConnectionRoutes.check))
    .handle("replaceToken", fromRoute("forges.replaceToken", forgeConnectionRoutes.replaceToken))
    .handle("open", fromRoute("forges.open", forgeConnectionRoutes.open))
    .handle("disconnect", fromRoute("forges.disconnect", forgeConnectionRoutes.disconnect)),
);
