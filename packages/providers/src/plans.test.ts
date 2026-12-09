import { describe, expect, it } from "vitest";
import { PLANS } from "./plans.ts";

describe("plans", () => {
  it("lists each provider's plans cheapest first", () => {
    for (const { plans } of Object.values(PLANS)) {
      const fees = plans.map((plan) => plan.feeUsd ?? Infinity);
      expect(fees).toEqual(fees.toSorted((a, b) => a - b));
    }
  });
});
