import { authClient } from "@/lib/auth-client";
import { forgetSession } from "@/lib/session";

/**
 * Signs in as the local developer (apps/api/src/auth/local-sign-in.ts). Only `nub run dev` serves
 * the endpoint, so this answers false anywhere else.
 */
export async function signInLocally() {
  if (!import.meta.env.DEV) return false;

  const { error } = await authClient.$fetch("/local/sign-in", { method: "POST", body: {} });

  forgetSession();

  return !error;
}
