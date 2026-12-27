import { describe, expect, test } from "vitest";
import { isPrivateHost, serverAddress } from "./server-url.ts";

describe("serverAddress", () => {
  test("keeps the origin and path, without the trailing slash or query", () => {
    expect(serverAddress(" https://git.example.com/gitea/?x=1 ")).toBe(
      "https://git.example.com/gitea",
    );
  });

  test.each([
    "gitea.example.com",
    "http://gitea.example.com",
    "https://user:secret@gitea.example.com",
    "https://localhost:3000",
    "https://gitea",
    "https://127.0.0.1",
    // `URL` turns every spelling of an IPv4 address into dotted decimal.
    "https://2130706433",
    "https://0x7f.1",
    "https://169.254.169.254",
    "https://10.1.2.3",
    "https://[::1]",
    "https://[::ffff:10.0.0.1]",
    "https://[fd00::1]",
    "https://a.localhost..",
    // Teredo, which wraps an IPv4 address.
    "https://[2001:0:7f00:1::]",
  ])("refuses %s", (address) => {
    expect(() => serverAddress(address)).toThrow();
  });

  test("a self-hosted Relay may use its own network", () => {
    expect(serverAddress("http://gitea:3000/", { allowPrivate: true })).toBe("http://gitea:3000");
  });

  test("public addresses aren't private", () => {
    expect(["gitlab.com", "8.8.8.8", "[2606:4700::1111]"].filter(isPrivateHost)).toEqual([]);
  });
});
