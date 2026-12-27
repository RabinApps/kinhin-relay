// Inviting people to a workspace by email and taking them out of it, on the Members page. Behind the
// "forges" flag.
import { useRouter } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { errorText } from "@/lib/api";
import { ROLE_LABELS } from "@/lib/roles";
import {
  cancelInvite,
  inviteMember,
  type InviteRole,
  leaveWorkspace,
  type PendingInvite,
  removeMember,
  type Team,
} from "@/lib/team";

/** The invite form and the invites waiting, for owners and admins. */
export function Invites({ team, workspaceName }: { team: Team; workspaceName: string }) {
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Invite people</CardTitle>
        <CardDescription>
          {team.canInvite
            ? `They get an email with a link to join ${workspaceName}. Only the address you invite can use it, and it works for 7 days.`
            : "This relay can't send email yet, so you can't invite people."}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 px-4">
        {team.canInvite && <InviteForm />}
        {team.invites.length > 0 && (
          <ul aria-label="Pending invites" className="grid divide-y">
            {team.invites.map((invite) => (
              <InviteRow key={invite.id} invite={invite} />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function InviteForm() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteRole>("member");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);

    try {
      await inviteMember(email.trim(), role);
      setEmail("");
      await router.invalidate();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="grid gap-2" onSubmit={(event) => void submit(event)}>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Email address" className="min-w-0 flex-1 basis-56">
          <Input
            type="email"
            required
            placeholder="teammate@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Select
          value={role}
          onValueChange={(value) => setRole(value === "admin" ? "admin" : "member")}
        >
          <SelectTrigger aria-label="Role" className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="member">{ROLE_LABELS.member}</SelectItem>
            <SelectItem value="admin">{ROLE_LABELS.admin}</SelectItem>
          </SelectContent>
        </Select>
        <Button type="submit" disabled={pending || !email.trim()}>
          {pending ? "Sending…" : "Send invite"}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function InviteRow({ invite }: { invite: PendingInvite }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    setPending(true);
    setError(null);

    try {
      await cancelInvite(invite.id);
      await router.invalidate();
    } catch (cause) {
      setError(errorText(cause));
      setPending(false);
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 first:pt-0 last:pb-0">
      <div className="grid min-w-0 flex-1 basis-40 gap-0.5">
        <span className="truncate text-sm font-medium">{invite.email}</span>
        <span className="truncate text-xs text-muted-foreground">
          Invited by {invite.invitedBy}, expires {day(invite.expiresAt)}
        </span>
        {error && (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        )}
      </div>
      <Badge variant={invite.role === "member" ? "idle" : "outline"}>
        {ROLE_LABELS[invite.role]}
      </Badge>
      <Button
        variant="outline"
        size="xs"
        disabled={pending}
        aria-label={`Cancel the invite for ${invite.email}`}
        onClick={() => void cancel()}
      >
        Cancel
      </Button>
    </li>
  );
}

/** Takes someone out of the workspace, after asking. */
export function RemoveMember({
  userId,
  name,
  workspaceName,
}: {
  userId: string;
  name: string;
  workspaceName: string;
}) {
  const router = useRouter();

  return (
    <ConfirmAction
      trigger="Remove"
      triggerLabel={`Remove ${name}`}
      title={`Remove ${name}?`}
      description={`They lose access to ${workspaceName}, and their machines stop taking its jobs. You can invite them again.`}
      action="Remove"
      run={async () => {
        await removeMember(userId);
        await router.invalidate();
      }}
    />
  );
}

/** Takes yourself out of the workspace, after asking. */
export function LeaveWorkspace({ workspaceName }: { workspaceName: string }) {
  return (
    <ConfirmAction
      trigger="Leave"
      title={`Leave ${workspaceName}?`}
      description="You lose access to it, and your machines stop taking its jobs. An owner or admin has to invite you to come back."
      action="Leave"
      run={async () => {
        await leaveWorkspace();
        // Opens another of their workspaces, or offers to make one.
        window.location.assign("/welcome");
      }}
    />
  );
}

function ConfirmAction({
  trigger,
  triggerLabel,
  title,
  description,
  action,
  run,
}: {
  trigger: string;
  triggerLabel?: string;
  title: string;
  description: string;
  action: string;
  run: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setPending(true);
    setError(null);

    try {
      await run();
      setOpen(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="xs" aria-label={triggerLabel}>
          {trigger}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <Button variant="destructive" disabled={pending} onClick={() => void confirm()}>
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
