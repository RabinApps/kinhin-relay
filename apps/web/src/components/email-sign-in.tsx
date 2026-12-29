import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";
import { forgetSession } from "@/lib/session";
import { afterSignIn, describeCodeError } from "@/lib/sign-in";

/**
 * Signing in with a code sent by email (apps/api/src/auth/email-sign-in.ts). The page never learns
 * whether the address has an account.
 */
export function EmailSignIn({ next }: { next?: string }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode() {
    setPending(true);
    setError(null);
    setCode("");

    const { error } = await authClient.emailOtp.sendVerificationOtp({
      email: email.trim(),
      type: "sign-in",
    });

    setPending(false);

    if (error) setError(describeCodeError(error));
    else setSent(true);
  }

  async function signIn() {
    setPending(true);
    setError(null);

    const { data, error } = await authClient.signIn.emailOtp({
      email: email.trim(),
      otp: code.trim(),
    });

    if (error) {
      setError(describeCodeError(error));
      setPending(false);

      return;
    }

    forgetSession();

    // An agent's sign-in answers with its own next page, and Better Auth's client goes there.
    if (data && "url" in data) return;
    // A full page load: the next page can be the API's, such as an install to finish.
    window.location.assign(afterSignIn(next));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void (sent ? signIn() : sendCode());
  }

  return (
    <form className="grid gap-3 border-t pt-3" onSubmit={submit}>
      {sent ? (
        <>
          <p role="status" className="text-sm text-muted-foreground">
            We sent an email to <span className="text-foreground">{email.trim()}</span>. Enter the
            code from it to sign in.
          </p>
          <Field label="6-digit code">
            <Input
              // A new input, focused as the step changes.
              key="code"
              autoFocus
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              className="font-mono tracking-widest"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
            />
          </Field>
        </>
      ) : (
        <Field label="Email address">
          <Input
            key="email"
            type="email"
            required
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button
        type="submit"
        variant="outline"
        size="lg"
        className="w-full"
        disabled={pending || (sent ? code.length !== 6 : !email.trim())}
      >
        {sent ? "Sign in" : "Email me a code"}
      </Button>
      {sent && (
        <div className="flex justify-between text-sm text-muted-foreground">
          <button
            type="button"
            className="hover:text-foreground disabled:opacity-50"
            disabled={pending}
            onClick={() => void sendCode()}
          >
            Send another code
          </button>
          <button
            type="button"
            className="hover:text-foreground disabled:opacity-50"
            disabled={pending}
            onClick={() => {
              setSent(false);
              setError(null);
            }}
          >
            Use another address
          </button>
        </div>
      )}
    </form>
  );
}
