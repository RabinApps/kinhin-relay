import { describe, expect, test } from "vitest";
import { scrubUrl } from "./analytics";

describe("scrubUrl", () => {
  test("drops the values of parameters that can name a repo, workflow or person", () => {
    expect(
      scrubUrl("https://relay.kinhin.dev/usage?repo=acme%2Fsecret&range=7d&person=ada#top"),
    ).toBe("https://relay.kinhin.dev/usage?repo=&range=7d&person=");
  });

  test("drops the token from an invite link", () => {
    expect(scrubUrl("https://relay.kinhin.dev/invite/secret-token?x=1")).toBe(
      "https://relay.kinhin.dev/invite?x=",
    );
  });

  test("leaves a URL with no parameters, or one it can't read, as it is", () => {
    expect(scrubUrl("https://relay.kinhin.dev/runners")).toBe("https://relay.kinhin.dev/runners");
    expect(scrubUrl("not a url")).toBe("not a url");
  });
});
