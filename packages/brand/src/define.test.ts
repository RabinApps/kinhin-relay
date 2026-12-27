import { describe, expect, it } from "vitest";
import { productName, productNameDefine } from "./define.ts";

describe("productName", () => {
  it("falls back to Kinhin Relay when the setting is unset or blank", () => {
    expect(productName(undefined)).toBe("Kinhin Relay");
    expect(productName("  ")).toBe("Kinhin Relay");
  });

  it("writes the deploy's name into the code as a string literal", () => {
    expect(productNameDefine(" Kinhin Pro ")).toEqual({
      "globalThis.KINHIN_RELAY_PRODUCT_NAME": '"Kinhin Pro"',
    });
  });
});
