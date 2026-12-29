import { describe, expect, it } from "vitest";
import { lockup, nameSlug, productName, productNameDefine } from "./define.ts";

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

describe("nameSlug", () => {
  it("writes the name as a heading's anchor does", () => {
    expect(nameSlug("Kinhin Pro")).toBe("kinhin-pro");
  });
});

describe("lockup", () => {
  it("puts everything after the first word in the badge", () => {
    expect(lockup("Kinhin Relay")).toEqual({ word: "kinhin", badge: "RELAY" });
    expect(lockup("Kinhin Pro")).toEqual({ word: "kinhin", badge: "PRO" });
    expect(lockup("Acme CI Router")).toEqual({ word: "acme", badge: "CI ROUTER" });
  });

  it("leaves the badge empty for a one-word name", () => {
    expect(lockup("Acme")).toEqual({ word: "acme", badge: "" });
  });
});
