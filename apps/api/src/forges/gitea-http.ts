// Calls to a Gitea or Forgejo server. Everything goes to the connection's own address: a redirect
// is only followed inside it, so the access token never reaches another host.
import { z } from "zod";
import { readText } from "./read-text.ts";
import { ForgeProblem } from "./types.ts";

const TIMEOUT_MS = 15_000;

export interface Reply<T> {
  status: number;
  /** The answer, or null when the server refused. */
  data: T | null;
  /** Why the server refused, in its words. */
  message: string;
}

export interface CallOptions {
  method?: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  json?: object;
}

const Refusal = z.object({ message: z.string() });

/** One request to the server. `path` starts with a slash. Throws ForgeProblem when it can't be reached. */
export async function call<T>(
  serverUrl: string,
  path: string,
  answer: z.ZodType<T>,
  { method = "GET", headers = {}, json }: CallOptions = {},
): Promise<Reply<T>> {
  const sent = new Headers(headers);
  sent.set("accept", "application/json");
  sent.set("user-agent", "kinhin-relay");
  const init: RequestInit = { method, redirect: "manual", headers: sent };

  if (json) {
    sent.set("content-type", "application/json");
    init.body = JSON.stringify(json);
  }

  const url = `${serverUrl}${path}`;
  let response = await send(url, init);

  // A renamed repository answers with its new path on the same server.
  if (isRedirect(response)) {
    const target = new URL(response.headers.get("location") ?? "", url).href;

    if (!target.startsWith(`${serverUrl}/`))
      throw new ForgeProblem(
        `${serverUrl} redirects to another address. Connect with the address the server redirects to.`,
      );
    response = await send(target, init);

    if (isRedirect(response)) throw new ForgeProblem(`${serverUrl} keeps redirecting.`);
  }

  const text = await readText(response);

  if (response.ok) {
    const read = parseWith(answer, text);

    if (!read) throw new Error(`Unexpected answer from ${method} ${path.split("?")[0]}`);

    return { status: response.status, data: read.data, message: "" };
  }

  return {
    status: response.status,
    data: null,
    message: parseWith(Refusal, text)?.data.message ?? "",
  };
}

async function send(url: string, init: RequestInit) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new ForgeProblem(
      `Relay couldn't reach ${new URL(url).origin}. Check the address and that the server is online.`,
      { cause: error },
    );
  }
}

const isRedirect = (response: Response) => response.status >= 300 && response.status < 400;

/** The JSON text as `schema` describes it, or null. No text, or other text, reads as null. */
export function parseWith<T>(schema: z.ZodType<T>, text: string) {
  const { success, data } = schema.safeParse(parseJson(text));

  return success ? { data } : null;
}

function parseJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
