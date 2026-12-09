/**
 * Email sign-in for local runs (`nub run dev` and the e2e suite), where there is no GitHub App to
 * sign in with. Better Auth's email OTP plugin sends a six-digit code, and this logs it instead of
 * emailing it, so a person reads it in the terminal and a test reads it from the stack log.
 *
 * Only `alchemy dev` sets LOCAL_SIGN_IN (packages/infra/src/stack.ts), so a deploy never offers it.
 */
import { emailOTP } from "better-auth/plugins";
import type { Env } from "../env.ts";
import { log } from "../log.ts";

export function localSignIn(env: Pick<Env, "LOCAL_SIGN_IN">) {
  if (env.LOCAL_SIGN_IN !== "true") return [];

  return [
    emailOTP({
      sendVerificationOTP: async ({ email, otp, type }) => {
        log.info("auth.local_sign_in_code", "local sign-in code", { email, otp, type });
      },
    }),
  ];
}
