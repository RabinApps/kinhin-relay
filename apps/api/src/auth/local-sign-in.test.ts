import { describe, expect, test } from "vitest";
import { localSignIn } from "./local-sign-in.ts";

describe("localSignIn", () => {
  test("adds email sign-in only when alchemy dev turns it on", () => {
    expect(localSignIn({})).toEqual([]);
    expect(localSignIn({ LOCAL_SIGN_IN: "false" })).toEqual([]);
    expect(localSignIn({ LOCAL_SIGN_IN: "true" }).map((plugin) => plugin.id)).toEqual([
      "email-otp",
    ]);
  });
});
