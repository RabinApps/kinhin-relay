// Which server addresses Relay will call. A workspace types them, so they can't be allowed to point
// at the network Relay itself runs in.
import { ForgeProblem } from "./types.ts";

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan"];

/**
 * The address as stored: https, no trailing slash, query or sign-in. Throws ForgeProblem for one
 * Relay won't call. `allowPrivate` is for a self-hosted Relay on the same network as its forge, and
 * for tests: it also allows http.
 */
export function serverAddress(input: string, { allowPrivate = false } = {}): string {
  let url: URL;

  try {
    url = new URL(input.trim());
  } catch {
    throw new ForgeProblem("Enter the server's full address, such as https://gitea.example.com.");
  }

  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:"))
    throw new ForgeProblem("The server's address must start with https://.");

  if (url.username || url.password)
    throw new ForgeProblem("Leave the user name and password out of the server's address.");

  if (!allowPrivate && isPrivateHost(url.hostname))
    throw new ForgeProblem("That's a private address. Use one that's reachable from the internet.");

  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Whether a URL host (as `URL` normalizes it) names this machine or a private network. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");

  if (host.startsWith("[")) return isPrivateV6(host.slice(1, -1));

  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPrivateV4(host.split(".").map(Number));

  return !host.includes(".") || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isPrivateV4([a = 0, b = 0]: number[]) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

// Only global unicast (2000::/3) is public. That leaves out loopback, link-local, unique local and
// IPv4-mapped addresses. 2001::/32, 2002::/16 and 64:ff9b::/96 wrap an IPv4 address, so they're out
// too.
function isPrivateV6(host: string) {
  const [first = 0, second = 0] = host.split(":").map((part) => Number.parseInt(part || "0", 16));

  return first < 0x2000 || first > 0x3fff || first === 0x2002 || (first === 0x2001 && second === 0);
}
