import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Brand } from "@/components/brand";
import { EmailSignIn } from "@/components/email-sign-in";
import { GitHubAppSetup } from "@/components/github-app-setup";
import { LegalNotice } from "@/components/legal-notice";
import { LocalSignIn } from "@/components/local-sign-in";
import { OrbitBackdrop } from "@/components/orbit-backdrop";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { authDisabled, getSession, signIn } from "@/lib/auth-client";
import { usePageTitle } from "@/lib/page-title";
import { signInSetup } from "@/lib/setup";
import {
  afterSignIn,
  AUTO_RETRY_DELAY_MS,
  canAutoRetry,
  describeSignInError,
  isApiPath,
  markAutoRetry,
  signInErrorURL,
} from "@/lib/sign-in";
import { type JsonObject, jsonText } from "@kinhin-relay/api-types";
import { PRODUCT_NAME } from "@kinhin-relay/brand";

// `error`: why the last sign-in failed, when GitHub's callback sends the browser back here.
type LoginSearch = { redirect?: string; error?: string };

export const Route = createFileRoute("/login")({
  validateSearch: (search: JsonObject): LoginSearch => ({
    redirect: jsonText(search.redirect),
    error: jsonText(search.error),
  }),
  beforeLoad: async ({ search }) => {
    if (authDisabled || (await getSession())) {
      const next = afterSignIn(search.redirect);

      throw isApiPath(next)
        ? redirect({ href: next, reloadDocument: true })
        : redirect({ to: next });
    }
  },
  // A relay deployed without a GitHub App creates one before anyone can sign in.
  loader: async () =>
    authDisabled ? { needsGitHubApp: false, emailSignIn: false } : await signInSetup(),
  component: LoginPage,
});

// Agent sign-in (apps/api/src/auth/agent-auth.ts) sends the browser here with the MCP client's signed
// authorization request in the query. Signing in carries it on (auth-client.ts).
function connectingAgent() {
  return new URLSearchParams(window.location.search).has("sig");
}

function LoginPage() {
  const { needsGitHubApp, emailSignIn } = Route.useLoaderData();

  return needsGitHubApp ? <SetupPage /> : <SignInPage emailSignIn={emailSignIn} />;
}

function SetupPage() {
  usePageTitle("Set up");
  const { redirect: requested } = Route.useSearch();

  return (
    <main className="relative isolate grid min-h-screen place-items-center overflow-hidden p-5">
      <OrbitBackdrop />
      <div className="flex w-full max-w-[400px] flex-col items-center gap-7">
        <Brand className="text-[23px]" />
        <GitHubAppSetup />
        {import.meta.env.DEV && (
          <div className="w-full">
            <LocalSignIn next={afterSignIn(requested)} />
          </div>
        )}
      </div>
    </main>
  );
}

function SignInPage({ emailSignIn }: { emailSignIn: boolean }) {
  usePageTitle("Sign in");
  const { redirect: requested, error: errorCode } = Route.useSearch();
  const next = afterSignIn(requested);
  const [retrying, setRetrying] = useState(() => canAutoRetry(errorCode));

  const [error, setError] = useState<string | null>(() =>
    retrying ? null : describeSignInError(errorCode),
  );

  async function signInWithGitHub() {
    setError(null);

    const { error } = await signIn.social({
      provider: "github",
      callbackURL: next,
      errorCallbackURL: signInErrorURL(),
    });

    if (error) {
      setRetrying(false);
      setError(error.message ?? "Sign-in failed");
    }
  }

  // GitHub was briefly rate-limiting sign-ins (lib/sign-in.ts): try once more on our own.
  useEffect(() => {
    if (!retrying) return;

    const timer = setTimeout(() => {
      markAutoRetry();
      void signInWithGitHub();
    }, AUTO_RETRY_DELAY_MS);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);

  return (
    <main className="relative isolate grid min-h-screen place-items-center overflow-hidden p-5">
      <OrbitBackdrop />
      <div className="flex w-full max-w-[400px] flex-col items-center gap-7">
        <Brand className="text-[23px]" />
        <Card className="w-full gap-4 rounded-2xl py-7">
          <CardHeader className="px-7">
            <CardTitle className="text-2xl leading-[30px] font-bold tracking-[-0.03em]">
              Sign in
            </CardTitle>
            <CardDescription className="text-[15px] leading-[23px]">
              {connectingAgent()
                ? `Sign in to connect an agent to ${PRODUCT_NAME}.`
                : "Route your GitHub Actions to the right runner."}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3.5 px-7">
            <Button
              size="lg"
              className="h-[46px] w-full rounded-lg text-[15px]"
              onClick={signInWithGitHub}
              disabled={retrying}
            >
              Sign in with GitHub
            </Button>
            {retrying && (
              <p className="text-sm text-muted-foreground">
                GitHub is busy right now. Trying again…
              </p>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
            {emailSignIn && <EmailSignIn next={next} />}
            {import.meta.env.DEV && <LocalSignIn next={next} />}
            <LegalNotice action="signing in" />
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
