import { describe, expect, it } from "vitest";
import { keepsDefaultName, markdownWithProductName } from "./product-name.mjs";

describe("markdownWithProductName", () => {
  it("renames the product in prose and leaves code and the Mac app's name alone", () => {
    const markdown =
      "Kinhin Relay routes jobs. The run shows `relay-test / Kinhin Relay`.\n\n```sh\necho Kinhin Relay\n```\n\nGet Kinhin Relay for Mac.";

    expect(markdownWithProductName(markdown, "Kinhin Pro")).toBe(
      "Kinhin Pro routes jobs. The run shows `relay-test / Kinhin Relay`.\n\n```sh\necho Kinhin Relay\n```\n\nGet Kinhin Relay for Mac.",
    );
  });

  it("keeps the Mac app's page as written", () => {
    expect(keepsDefaultName("docs/get-started/mac-app")).toBe(true);
    expect(keepsDefaultName("/repo/apps/site/src/content/docs/docs/get-started/mac-app.md")).toBe(
      true,
    );
    expect(keepsDefaultName("docs/reference/faq")).toBe(false);
  });
});
