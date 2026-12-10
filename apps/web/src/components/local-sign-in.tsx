import { useState } from "react";
import { Button } from "@/components/ui/button";
import { signInLocally } from "@/lib/local-sign-in";

// Under `nub run dev` there is often no GitHub App to sign in with, so the login page offers a
// one-click sign-in as a local developer (lib/local-sign-in.ts). Dev builds only.
export function LocalSignIn({ next }: { next: string }) {
  const [error, setError] = useState<string | null>(null);

  async function signIn() {
    setError(null);

    if (await signInLocally()) window.location.assign(next);
    else setError("Local sign-in is only available under nub run dev.");
  }

  return (
    <div className="flex flex-col gap-2 border-t pt-3">
      <Button variant="outline" className="w-full" onClick={() => void signIn()}>
        Sign in as local developer
      </Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
