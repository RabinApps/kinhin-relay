/**
 * One-click sign-in for `nub run dev`, where there is often no GitHub App to sign in with. It signs
 * the browser in as a fixed local developer, who has already agreed to the current terms, so
 * approving a machine on /device takes one click.
 *
 * Only `alchemy dev` sets LOCAL_SIGN_IN (packages/infra/src/stack.ts), so a deploy never offers it.
 */
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { LEGAL_VERSIONS } from "@kinhin-relay/activity";
import type { Env } from "../env.ts";

const LOCAL_DEVELOPER = { email: "dev@localhost", name: "Local developer" };

export function localSignIn(env: Pick<Env, "LOCAL_SIGN_IN">): BetterAuthPlugin[] {
  if (env.LOCAL_SIGN_IN !== "true") return [];

  return [
    {
      id: "local-sign-in",
      endpoints: {
        signInLocally: createAuthEndpoint("/local/sign-in", { method: "POST" }, async (ctx) => {
          const adapter = ctx.context.internalAdapter;
          const found = await adapter.findUserByEmail(LOCAL_DEVELOPER.email);

          const user =
            found?.user ??
            (await adapter.createUser(
              {
                ...LOCAL_DEVELOPER,
                emailVerified: true,
                termsVersion: LEGAL_VERSIONS.terms,
                privacyVersion: LEGAL_VERSIONS.privacy,
                legalAgreedAt: new Date(),
              },
              { method: "local-sign-in" },
            ));

          const session = await adapter.createSession(user.id, false);
          await setSessionCookie(ctx, { session, user });

          return ctx.json({ ok: true });
        }),
      },
    },
  ];
}
