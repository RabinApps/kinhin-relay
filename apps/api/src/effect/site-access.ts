import { HttpApiBuilder } from "effect/http-api";
import { accessRoutes } from "../routes/access.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Who a companion site's caller is. It reads its own bearer token, so it has no session middleware.

export const SiteAccessLive = HttpApiBuilder.group(KinhinRelayApi, "siteAccess", (handlers) =>
  handlers.handle("get", fromRoute("siteAccess.get", accessRoutes.get)),
);
