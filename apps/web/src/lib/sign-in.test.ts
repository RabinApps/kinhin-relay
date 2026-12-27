import { describe, expect, test } from "vitest";
import { afterSignIn, describeCodeError, isApiPath } from "./sign-in";

describe("afterSignIn", () => {
  test("keeps a path on this host, query included", () => {
    const next = "/api/auth/site/authorize?redirect_uri=https%3A%2F%2Fpro.example.com%2Fauth";
    expect(afterSignIn(next)).toBe(next);
    expect(afterSignIn("/activity?range=7d")).toBe("/activity?range=7d");
  });

  test.each([
    undefined,
    "",
    "runners",
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "javascript:alert(1)",
  ])("sends %j to the dashboard", (next) => {
    expect(afterSignIn(next)).toBe("/runners");
  });
});

test("only the API's paths need a page load", () => {
  expect(isApiPath("/api/auth/site/authorize?state=a")).toBe(true);
  expect(isApiPath("/apis")).toBe(false);
  expect(isApiPath("/runners")).toBe(false);
});

describe("what a refused code says", () => {
  test("a wrong code and an expired one read the same", () => {
    expect(describeCodeError({ code: "INVALID_OTP", status: 400 })).toBe(
      describeCodeError({ code: "OTP_EXPIRED", status: 400 }),
    );
  });

  test("a rate limit says to wait, whatever its code", () => {
    expect(describeCodeError({ status: 429 })).toContain("Wait a while");
  });
});
