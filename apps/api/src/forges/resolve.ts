// What a connected server's name points to. serverAddress refuses a private address someone types;
// this refuses a public name that leads to one. It's asked each time a client is opened, because the
// name's owner can change where it points after connecting.
import { z } from "zod";
import type { Env } from "../env.ts";
import { isPrivateHost } from "./server-url.ts";
import { ForgeProblem } from "./types.ts";

const DNS_URL = "https://cloudflare-dns.com/dns-query";

const TIMEOUT_MS = 5_000;

// The record types asked for. An answer also lists the CNAMEs on the way, which are names.
const ADDRESS_TYPES = { A: 1, AAAA: 28 } as const;

// Status 0 is found, 3 is no such name.
const Answer = z.object({
  Status: z.number(),
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).default([]),
});

/** Throws a ForgeProblem when the server's name leads to a private address, or can't be looked up. */
export async function refusePrivateName(
  env: Pick<Env, "KINHIN_RELAY_PRIVATE_FORGES">,
  serverUrl: string,
) {
  if (env.KINHIN_RELAY_PRIVATE_FORGES === "true") return;
  const { hostname } = new URL(serverUrl);

  if (isPrivateHost(hostname)) throw privateAddress(hostname);

  // An address needs no looking up.
  if (hostname.startsWith("[") || /^[\d.]+$/.test(hostname)) return;

  const found = (await Promise.all([lookUp(hostname, "A"), lookUp(hostname, "AAAA")])).flat();

  if (found.length === 0)
    throw new ForgeProblem(`${hostname} has no address. Check the server's address.`);

  // One private address among public ones is enough: a call may go to any of them.
  if (found.some(isPrivateHost)) throw privateAddress(hostname);
}

const privateAddress = (hostname: string) =>
  new ForgeProblem(
    `${hostname} points to a private address. Use one that's reachable from the internet.`,
  );

/** The name's addresses, written as `URL` writes a host. */
async function lookUp(name: string, type: keyof typeof ADDRESS_TYPES) {
  try {
    const query = new URLSearchParams({ name, type });

    const response = await fetch(`${DNS_URL}?${query}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!response.ok) throw new Error(`DNS answered ${response.status}`);
    const { Status, Answer: records } = Answer.parse(await response.json());

    if (Status !== 0 && Status !== 3) throw new Error(`DNS answered with status ${Status}`);

    return records
      .filter((record) => record.type === ADDRESS_TYPES[type])
      .map(({ data }) => new URL(type === "A" ? `http://${data}` : `http://[${data}]`).hostname);
  } catch (error) {
    throw new ForgeProblem(`Relay couldn't look up ${name}. Try again in a minute.`, {
      cause: error,
    });
  }
}
