import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { errorText } from "@/lib/api";
import { createWorkspace } from "@/lib/team";

/**
 * Makes a workspace by name, for a team whose code isn't on GitHub. It becomes the active one, so
 * `onCreated` should load the next page in full: everything on screen is from the old one.
 */
export function CreateWorkspaceForm({
  onCreated,
  autoFocus = false,
}: {
  onCreated: () => void;
  autoFocus?: boolean;
}) {
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);

    try {
      await createWorkspace(name.trim());
      onCreated();
    } catch (cause) {
      setError(errorText(cause));
      setPending(false);
    }
  }

  return (
    <form className="grid gap-3" onSubmit={(event) => void submit(event)}>
      <Field label="Workspace name">
        <Input
          required
          autoFocus={autoFocus}
          maxLength={60}
          placeholder="Your team or company"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" variant="outline" disabled={pending || !name.trim()}>
        {pending ? "Creating…" : "Create workspace"}
      </Button>
    </form>
  );
}

export function CreateWorkspaceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create a workspace</DialogTitle>
          <DialogDescription>
            You'll be its owner, and you can invite people to it by email. To route jobs from
            GitHub, add an organization instead.
          </DialogDescription>
        </DialogHeader>
        <CreateWorkspaceForm autoFocus onCreated={() => window.location.assign("/runners")} />
      </DialogContent>
    </Dialog>
  );
}
