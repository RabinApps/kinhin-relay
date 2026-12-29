// Whether a delivery came from the GitLab server Relay connected. From 19.1 GitLab signs each one
// the way standardwebhooks.com describes. An older server sends the secret itself.

const encoder = new TextEncoder();

/** The HMAC key a connection's secret stands for: 32 bytes, the length GitLab asks for. */
const signingKey = (secret: string) => crypto.subtle.digest("SHA-256", encoder.encode(secret));

/** The secret as the `signing_token` GitLab takes. */
export async function signingToken(secret: string) {
  return `whsec_${toBase64(await signingKey(secret))}`;
}

export async function verifyGitLabWebhook(
  headers: Headers,
  body: string,
  secret: string,
): Promise<boolean> {
  const signatures = headers.get("webhook-signature");

  // The timestamp is signed but not checked for age: Relay may read a delivery late, and a job event
  // that arrives twice changes nothing.
  if (signatures) {
    const message = `${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${body}`;
    const expected = `v1,${toBase64(await hmac(await signingKey(secret), message))}`;
    const matches = await Promise.all(signatures.split(" ").map((one) => isSame(one, expected)));

    return matches.includes(true);
  }

  const token = headers.get("x-gitlab-token");

  return token !== null && isSame(token, secret);
}

/** Compares digests, so the time it takes says nothing about where or how the two differ. */
async function isSame(given: string, expected: string) {
  const key = crypto.getRandomValues(new Uint8Array(32)).buffer;
  const [a, b] = await Promise.all([hmac(key, given), hmac(key, expected)]);
  const other = new Uint8Array(b);

  return new Uint8Array(a).reduce((diff, byte, i) => diff | (byte ^ (other[i] ?? 0)), 0) === 0;
}

async function hmac(key: ArrayBuffer, message: string) {
  const imported = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  return crypto.subtle.sign("HMAC", imported, encoder.encode(message));
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
