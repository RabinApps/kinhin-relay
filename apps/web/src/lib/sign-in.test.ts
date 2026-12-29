import { describe, expect, test } from "vitest";
import { afterSignIn, isApiPath } from "./sign-in";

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
