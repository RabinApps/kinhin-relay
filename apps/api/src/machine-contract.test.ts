// The machine contract (@kinhin-relay/machine-protocol/contract) describes routes this API serves
// with plain handlers, so nothing at run time ties the two together. These tests do: each answer
// the contract documents must be exactly what its handler returns once sent as JSON, and every
// documented route must be one the API serves.
import { describe, expect, expectTypeOf, test } from "vitest";
import type { z } from "zod";
import {
  ClaimAnswer,
  FeedbackBody,
  JobDetail,
  JobFailure,
  JobsPage,
  MachineAnswer,
  MachineSettings,
  machineContract,
  MeAnswer,
  SharingBody,
  SUPPORTED_CLIENTS,
  WorkspaceChoice,
} from "@kinhin-relay/machine-protocol/contract";
import { MACHINE_CLIENT_IDS } from "./auth/auth.ts";
import { KinhinRelayApi } from "./effect/api.ts";
import type { MachineFeedbackBody } from "./feedback/store.ts";
import type { enrollRoutes } from "./routes/machines/enroll.ts";
import type { machineTokenRoutes } from "./routes/machines/machine-token.ts";
import type { SharingBody as SharingBodyZod } from "./routes/machines/shared.ts";

// A value as JSON.stringify sends it: dates become strings, and a key whose value may be
// undefined becomes optional.
type Json<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Json<U>[]
    : T extends object
      ? Flat<
          { [K in keyof T as Kept<T, K, false>]: Json<T[K]> } & {
            [K in keyof T as Kept<T, K, true>]?: Json<Exclude<T[K], undefined>>;
          }
        >
      : T;

type Flat<T> = { [K in keyof T]: T[K] };

// The keys JSON keeps (symbols, such as an RPC stub's dispose, aren't sent), split by whether the
// value may be undefined.
type Kept<T, K extends keyof T, Optional extends boolean> = K extends symbol
  ? never
  : (undefined extends T[K] ? true : false) extends Optional
    ? K
    : never;

// A schema's encoded type without `readonly`, to compare with Json.
type Plain<T> = T extends readonly (infer U)[]
  ? Plain<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Plain<T[K]> }
    : T;

type Answer<F extends (...args: never[]) => Promise<unknown>> = Json<Awaited<ReturnType<F>>>;

describe("the machine contract", () => {
  test("documents each answer exactly as its handler sends it", () => {
    expectTypeOf<Answer<typeof enrollRoutes.postClaim>>().toEqualTypeOf<
      Plain<typeof ClaimAnswer.Encoded>
    >();
    expectTypeOf<Answer<typeof machineTokenRoutes.me>>().toEqualTypeOf<
      Plain<typeof MeAnswer.Encoded>
    >();
    // Pausing answers through a Response, with the same machine as a sharing change.
    expectTypeOf<Answer<typeof machineTokenRoutes.putMeSharing>>().toEqualTypeOf<
      Plain<typeof MachineAnswer.Encoded>
    >();
    expectTypeOf<Answer<typeof machineTokenRoutes.meWorkspaces>>().toEqualTypeOf<
      Plain<typeof WorkspaceChoice.Encoded>
    >();
    expectTypeOf<Answer<typeof machineTokenRoutes.meJobs>>().toEqualTypeOf<
      Plain<typeof JobsPage.Encoded>
    >();
    expectTypeOf<Answer<typeof machineTokenRoutes.meJobsByJobId>>().toEqualTypeOf<
      Plain<typeof JobDetail.Encoded>
    >();
    expectTypeOf<Answer<typeof machineTokenRoutes.meJobsByJobIdFailure>>().toEqualTypeOf<
      Plain<typeof JobFailure.Encoded>
    >();
    // The form is a JSON Schema document, so only its values are checked field by field.
    expectTypeOf<Answer<typeof machineTokenRoutes.meSettings>["values"]>().toEqualTypeOf<
      Plain<typeof MachineSettings.Encoded>["values"]
    >();
  });

  test("documents each request body the handlers accept", () => {
    expectTypeOf<z.input<typeof SharingBodyZod>>().toEqualTypeOf<
      Plain<typeof SharingBody.Encoded>
    >();
    expectTypeOf<z.input<typeof MachineFeedbackBody>>().toEqualTypeOf<
      Plain<typeof FeedbackBody.Encoded>
    >();
  });

  test("documents only routes the API serves", () => {
    const served = new Set(
      Object.values(KinhinRelayApi.groups).flatMap((group) =>
        Object.values(group.endpoints).map((endpoint) => `${endpoint.method} ${endpoint.path}`),
      ),
    );

    const documented = Object.entries(machineContract().paths).flatMap(([path, item]) =>
      Object.keys(item).map(
        (method) => `${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ":$1")}`,
      ),
    );

    // Better Auth serves the device flow under /api/auth.
    const missing = documented.filter(
      (route) => !route.includes(" /api/auth/") && !served.has(route) && !servedByAction(route),
    );

    expect(missing).toEqual([]);
  });

  test("names the device-flow clients the API accepts", () => {
    expect([...MACHINE_CLIENT_IDS].toSorted()).toEqual(["kinhin", "kinhin-relay-cli"].toSorted());
    expect(Object.keys(SUPPORTED_CLIENTS).toSorted()).toEqual(["kinhin", "kinhin-relay"]);
  });
});

// Pause and resume are served by one route, POST /api/machines/me/:action.
function servedByAction(route: string) {
  return route === "POST /api/machines/me/pause" || route === "POST /api/machines/me/resume";
}
