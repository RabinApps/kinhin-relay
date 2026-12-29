import { HttpApiBuilder } from "effect/http-api";
import { teamRoutes } from "../routes/team.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Making a workspace, and inviting and removing its people (src/routes/team.ts).

export const TeamLive = HttpApiBuilder.group(KinhinRelayApi, "team", (handlers) =>
  handlers
    .handle("options", fromRoute("team.options", teamRoutes.options))
    .handle("create", fromRoute("team.create", teamRoutes.create))
    .handle("team", fromRoute("team.team", teamRoutes.team))
    .handle("invite", fromRoute("team.invite", teamRoutes.invite))
    .handle("cancelInvite", fromRoute("team.cancelInvite", teamRoutes.cancelInvite))
    .handle("removeMember", fromRoute("team.removeMember", teamRoutes.removeMember))
    .handle("leave", fromRoute("team.leave", teamRoutes.leave))
    .handle("viewInvite", fromRoute("team.viewInvite", teamRoutes.viewInvite))
    .handle("acceptInvite", fromRoute("team.acceptInvite", teamRoutes.acceptInvite)),
);
