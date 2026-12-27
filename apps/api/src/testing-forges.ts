import type { Env } from "./env.ts";
import * as testing from "./testing.ts";

/** An email the test deploy sent. */
export type SentEmail = { to: string; subject: string; text: string };

/** A test env with the "forges" flag on and email going to `sent`. */
export async function forgesEnv(overrides: Partial<Env> = {}) {
  const sent: SentEmail[] = [];

  const env = await testing.createTestEnv({
    env: {
      FLAGS: testing.stub<Flagship>({
        getBooleanValue: async (key: string, fallback: boolean) => key === "forges" || fallback,
      }),
      EMAIL: testing.stub<SendEmail>({ send: async (email: SentEmail) => void sent.push(email) }),
      ...overrides,
    },
  });

  return { env, sent };
}

/** The error code an answer carries. */
export async function errorCode(response: Response) {
  const body = await response.json<{ code?: string; error?: { code: string } }>();

  return body.error?.code ?? body.code;
}
