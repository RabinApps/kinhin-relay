import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { errorText } from "@/lib/api";
import { createGitHubApp } from "@/lib/setup";

// A relay deployed without a GitHub App (a one-click deploy from alchemy.new) opens here first.
export function GitHubAppSetup() {
  const [organization, setOrganization] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    setBusy(true);
    setError(null);

    try {
      await createGitHubApp(organization.trim());
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  }

  return (
    <Card className="w-full">
      <CardHeader>
        <CardTitle>Create your GitHub App</CardTitle>
        <CardDescription>
          Your relay needs its own GitHub App to receive jobs and sign you in. GitHub shows you the
          App with its permissions filled in, and you create it with one click.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <label className="flex flex-col gap-1.5 text-sm">
          <span>Organization (optional)</span>
          <Input
            value={organization}
            onChange={(event) => setOrganization(event.target.value)}
            placeholder="Leave empty for your personal account"
            autoComplete="off"
          />
          <span className="text-muted-foreground">
            Create the App under the organization whose repositories will use the relay. Only that
            account can install it.
          </span>
        </label>
        <Button
          size="lg"
          className="w-full font-bold"
          onClick={() => void create()}
          disabled={busy}
        >
          Create GitHub App
        </Button>
        {error && <p className="text-sm text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}
