import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";

// Email sign-in for `nub run dev`, where there is often no GitHub App to sign in with. The API logs
// the code instead of emailing it (apps/api/src/auth/local-sign-in.ts; `nub run dev:code` prints it), and only
// `alchemy dev` turns that on, so the login page shows this form in dev builds only.
export function LocalSignIn({ next }: { next: string }) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode(event: FormEvent) {
    event.preventDefault();
    setError(null);

    const { error } = await authClient.$fetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email, type: "sign-in" },
    });

    if (error) return setError(error.message ?? "Could not send a code");
    setSent(true);
  }

  async function signInWithCode(event: FormEvent) {
    event.preventDefault();
    setError(null);

    const { error } = await authClient.$fetch("/sign-in/email-otp", {
      method: "POST",
      body: { email, otp: code },
    });

    if (error) return setError(error.message ?? "That code didn't work");
    window.location.assign(next);
  }

  return (
    <form className="flex flex-col gap-2 border-t pt-3" onSubmit={sent ? signInWithCode : sendCode}>
      <p className="text-sm text-muted-foreground">
        {sent
          ? "Run nub run dev:code in the repository to see your code, then enter it here."
          : "Local development: sign in with any email address."}
      </p>
      {sent ? (
        <Input
          aria-label="Code"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          required
        />
      ) : (
        <Input
          aria-label="Email"
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
      )}
      <Button type="submit" variant="outline" className="w-full">
        {sent ? "Sign in with code" : "Email me a code"}
      </Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </form>
  );
}
