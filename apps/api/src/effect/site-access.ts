import { HttpApiBuilder } from "effect/http-api";
import { accessRoutes } from "../routes/access.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Who a companion site's caller is, which reads its own bearer token and so has no session
// middleware, and approving a sign-in to that site.

export const SiteAccessLive = HttpApiBuilder.group(KinhinRelayApi, "siteAccess", (handlers) =>
  handlers
    .handle("get", fromRoute("siteAccess.get", accessRoutes.get))
    .handle(
      "postDeviceApprove",
      fromRoute("siteAccess.postDeviceApprove", accessRoutes.postDeviceApprove),
    ),
);
