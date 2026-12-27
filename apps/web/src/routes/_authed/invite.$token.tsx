import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { AppError } from "@kinhin-relay/errors";
import { useState } from "react";
import { Brand } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { errorText } from "@/lib/api";
import { usePageTitle } from "@/lib/page-title";
import { signOut } from "@/lib/session";
import { acceptInvite, type InviteView, viewInvite } from "@/lib/team";

type Loaded = { kind: "invite"; invite: InviteView } | { kind: "error"; message: string };

// Where an invite's email links to (apps/api/src/workspaces/invites.ts). Signed out, the _authed
// guard sends them to sign in first and back here.
export const Route = createFileRoute("/_authed/invite/$token")({
  loader: async ({ params }): Promise<Loaded> => {
    try {
      return { kind: "invite", invite: await viewInvite(params.token) };
    } catch (cause) {
      // An invite that's no longer good. Anything else (offline, say) is the error page's.
      if (cause instanceof AppError && cause.status === 404)
        return { kind: "error", message: cause.message };
      throw cause;
    }
  },
  component: InvitePage,
});

function InvitePage() {
  usePageTitle("Invite");
  const loaded = Route.useLoaderData();

  return (
    <main className="grid min-h-screen place-items-center p-4">
      <div className="flex w-full max-w-sm flex-col items-center gap-6">
        <Link to="/" aria-label="kinhin-relay home" className="rounded-md">
          <Brand />
        </Link>
        <Card className="w-full">
          {loaded.kind === "error" ? (
            <CardHeader>
              <CardTitle>You can't use this invite</CardTitle>
              <CardDescription>{loaded.message}</CardDescription>
            </CardHeader>
          ) : (
            <Invite invite={loaded.invite} />
          )}
        </Card>
      </div>
    </main>
  );
}

function Invite({ invite }: { invite: InviteView }) {
  const { token } = Route.useParams();
  const { workspace, email, role, invitedBy, standing, signedInAs } = invite;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function accept() {
    setPending(true);
    setError(null);

    try {
      await acceptInvite(token);
      // A full page load, since the workspace they had open just changed.
      window.location.assign("/runners");
    } catch (cause) {
      setError(errorText(cause));
      setPending(false);
    }
  }

  return (
    <>
      <CardHeader>
        <CardTitle>Join {workspace.name}</CardTitle>
        <CardDescription>
          {invitedBy} invited {email} to this workspace as{" "}
          {role === "admin" ? "an admin" : "a member"}.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm">
        {standing === "ready" && (
          <Button
            size="lg"
            className="w-full font-bold"
            disabled={pending}
            onClick={() => void accept()}
          >
            {pending ? "Joining…" : "Join workspace"}
          </Button>
        )}
        {standing === "other_email" && (
          <p>
            You're signed in as {signedInAs}. Only {email} can accept this invite, so sign in with
            that address.
          </p>
        )}
        {standing === "unverified" && (
          <p>
            GitHub hasn't verified {signedInAs} yet. Verify it in your GitHub settings, then sign in
            with GitHub again to accept this invite.
          </p>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {standing !== "ready" && <SignInAgain back={`/invite/${token}`} />}
      </CardContent>
    </>
  );
}

function SignInAgain({ back }: { back: string }) {
  const router = useRouter();

  async function signInAgain() {
    await signOut();
    await router.navigate({ to: "/login", search: { redirect: back } });
  }

  return (
    <Button variant="outline" className="w-full" onClick={() => void signInAgain()}>
      Sign in again
    </Button>
  );
}
