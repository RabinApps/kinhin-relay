import { afterEach, describe, expect, test, vi } from "vitest";
import { refusePrivateName } from "./resolve.ts";

type DnsRecord = { type: number; data: string };

// Answers the lookups with these records, and keeps what was asked.
function dns(records: { A?: DnsRecord[]; AAAA?: DnsRecord[] }, status = 0) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const { host, searchParams } = new URL(input);
    expect(host).toBe("cloudflare-dns.com");
    const type = searchParams.get("type") === "A" ? "A" : "AAAA";
    asked.push(`${type} ${searchParams.get("name")}`);

    return Response.json({ Status: status, Answer: records[type] });
  });

  return asked;
}

const a = (data: string) => ({ type: 1, data });
const aaaa = (data: string) => ({ type: 28, data });
const check = (url = "https://git.example.com/gitea") => refusePrivateName({}, url);

afterEach(() => vi.unstubAllGlobals());

describe("refusePrivateName", () => {
  test("takes a name that leads to public addresses, past its CNAMEs", async () => {
    const asked = dns({
      A: [{ type: 5, data: "lb.example.net." }, a("93.184.216.34")],
      AAAA: [aaaa("2606:2800:220:1::1")],
    });

    await check();
    expect(asked).toEqual(["A git.example.com", "AAAA git.example.com"]);
  });

  test.each([
    ["a private IPv4 address", { A: [a("10.0.0.5")] }],
    ["this machine", { A: [a("127.0.0.1")] }],
    ["cloud metadata", { A: [a("169.254.169.254")] }],
    ["a private address beside a public one", { A: [a("93.184.216.34"), a("192.168.1.2")] }],
    ["a private IPv6 address only", { A: [a("93.184.216.34")], AAAA: [aaaa("fd00::1")] }],
    ["an IPv4 address inside an IPv6 one", { AAAA: [aaaa("::ffff:10.0.0.1")] }],
  ])("refuses a name that leads to %s", async (_, records) => {
    dns(records);
    await expect(check()).rejects.toThrow("points to a private address");
  });

  test("refuses a name with no address, and says so when the lookup fails", async () => {
    dns({}, 3);
    await expect(check()).rejects.toThrow("has no address");
    dns({}, 2);
    await expect(check()).rejects.toThrow("couldn't look up");
    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    await expect(check()).rejects.toThrow("couldn't look up");
  });

  test("looks nothing up for an address, or where private servers are allowed", async () => {
    const asked = dns({ A: [a("10.0.0.5")] });
    await check("https://93.184.216.34");
    await expect(check("https://10.0.0.5")).rejects.toThrow("private address");
    await refusePrivateName({ KINHIN_RELAY_PRIVATE_FORGES: "true" }, "http://git.lan");
    expect(asked).toEqual([]);
  });
});
