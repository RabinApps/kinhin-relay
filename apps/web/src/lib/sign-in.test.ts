import { describe, expect, test } from "vitest";
import { afterSignIn, describeCodeError } from "./sign-in";

const origin = "https://relay.example.com";

describe("where a sign-in goes next", () => {
  test("goes back to the page on this host that asked for it, query and all", () => {
    expect(afterSignIn("/device?code=ABCD-1234", origin)).toBe(`${origin}/device?code=ABCD-1234`);
    expect(afterSignIn("/invite/token", origin)).toBe(`${origin}/invite/token`);
    expect(afterSignIn(`${origin}/usage`, origin)).toBe(`${origin}/usage`);
  });

  test("goes to Runners when nothing asked", () => {
    expect(afterSignIn(undefined, origin)).toBe(`${origin}/runners`);
  });

  test.each([
    "https://evil.example/runners",
    "//evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/\t/evil.example",
    "https://relay.example.com@evil.example",
    "https://relay.example.com.evil.example",
    "http://relay.example.com/runners",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https://",
  ])("ignores %j, which leaves this host", (next) => {
    expect(afterSignIn(next, origin)).toBe(`${origin}/runners`);
  });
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
