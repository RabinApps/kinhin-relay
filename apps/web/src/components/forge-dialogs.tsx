// The dialogs of Settings › Git servers: connect one, replace its token, disconnect it, and the CI
// file that routes a repository's jobs.
import type { ForgeConnection, ForgeScopeKind } from "@kinhin-relay/api-types";
import { ArrowUpRightIcon, CheckIcon, CopyIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { CodeBlock } from "@/components/code-block";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
import { type CiFile, ciSetup } from "@/lib/forge-ci";
import { connectForge, disconnectForge, replaceForgeToken } from "@/lib/forge-connections";
import {
  FORGE_IDS,
  type ForgeId,
  FORGES,
  MIN_VERSIONS,
  SCOPE_KINDS,
  scopeKindsOf,
  scopeOf,
  scopeText,
  serverName,
  tokenPage,
} from "@/lib/forges";
import { onChoice } from "@/lib/search-params";
import { useCopy } from "@/lib/use-copy";

const link = "inline-flex items-center gap-0.5 text-foreground underline underline-offset-2";

/** Runs a dialog's one action, keeping why it failed. */
function useAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setPending(true);
    setError(null);

    try {
      await action();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setPending(false);
    }
  }

  return { pending, error, run };
}

const Problem = ({ children }: { children: string | null }) =>
  children && (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  );

/** Connects a server, then shows the CI file to add. */
export function ConnectForgeDialog({
  onClose,
  onConnected,
}: {
  onClose: () => void;
  onConnected: (connection: ForgeConnection) => void;
}) {
  const [connected, setConnected] = useState<ForgeConnection | null>(null);
  const { pending, error, run } = useAction();

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-xl">
        {connected ? (
          <CiFileStep connection={connected} title="Connected" onClose={onClose} />
        ) : (
          <ConnectForm
            pending={pending}
            error={error}
            onSubmit={(input) =>
              run(async () => {
                const connection = await connectForge(input);
                onConnected(connection);
                setConnected(connection);
              })
            }
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ConnectForm({
  pending,
  error,
  onSubmit,
}: {
  pending: boolean;
  error: string | null;
  onSubmit: (input: Parameters<typeof connectForge>[0]) => void;
}) {
  const [forge, setForge] = useState<ForgeId>("gitea");
  const [address, setAddress] = useState(FORGES.gitea.address);
  const [scopeKind, setScopeKind] = useState<ForgeScopeKind>("repository");
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const scope = scopeOf(forge, scopeKind);
  const ready = address.trim() && token.trim() && (!scope.field || name.trim());

  function chooseForge(next: ForgeId) {
    // Keep an address someone typed; swap one the form filled in.
    if (address === FORGES[forge].address) setAddress(FORGES[next].address);

    if (!FORGES[next].scopes[scopeKind]) setScopeKind("repository");
    setForge(next);
  }

  function submit(event: FormEvent) {
    event.preventDefault();

    if (ready && !pending)
      onSubmit({
        forge,
        serverUrl: address.trim(),
        scopeKind,
        scope: scope.field ? name.trim() : "",
        token: token.trim(),
      });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Connect a Git server</DialogTitle>
        <DialogDescription>
          Works with {MIN_VERSIONS}. The server must be reachable from the internet.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="grid min-w-0 gap-4">
        <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
          <Field label="Server">
            <Select value={forge} onValueChange={onChoice(FORGE_IDS, chooseForge)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {FORGE_IDS.map((id) => (
                  <SelectItem key={id} value={id}>
                    {FORGES[id].name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Address">
            <Input
              type="url"
              required
              spellCheck={false}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={`https://${forge}.example.com`}
            />
          </Field>
          <Field label="Connect">
            <Select value={scopeKind} onValueChange={onChoice(SCOPE_KINDS, setScopeKind)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {scopeKindsOf(forge).map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {scopeOf(forge, kind).label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {scope.field && (
            <Field label={scope.field}>
              <Input
                required
                spellCheck={false}
                autoCapitalize="none"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={scope.example}
              />
            </Field>
          )}
        </div>
        {scope.note && <p className="text-sm text-muted-foreground">{scope.note}</p>}
        <TokenField
          forge={forge}
          scopeKind={scopeKind}
          address={address}
          token={token}
          onChange={setToken}
        />
        <Problem>{error}</Problem>
        <DialogFooter>
          <Button type="submit" disabled={pending || !ready}>
            {pending ? "Connecting…" : "Connect"}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

/** The access token's field, with how to make the token and who its jobs are trusted to. */
function TokenField({
  forge,
  scopeKind,
  address,
  token,
  onChange,
}: {
  forge: ForgeId;
  scopeKind: ForgeScopeKind;
  address: string;
  token: string;
  onChange: (token: string) => void;
}) {
  const { name, tokenSteps } = FORGES[forge];
  const { as, permissions } = scopeOf(forge, scopeKind);
  const page = tokenPage(forge, address);

  return (
    <div className="grid gap-3">
      <Field label="Access token" hint="Stored encrypted and never shown again.">
        <Input
          type="password"
          required
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(e) => onChange(e.target.value)}
          placeholder={`Paste the ${name} token`}
        />
      </Field>
      <div className="grid gap-2 rounded-md border bg-muted/40 px-3 py-2.5 text-xs">
        <p>
          Sign in to {name} as {as}. {tokenSteps}{" "}
          {page && (
            <a href={page} target="_blank" rel="noreferrer" className={link}>
              Open the token page
              <ArrowUpRightIcon aria-hidden className="size-3" />
            </a>
          )}
        </p>
        <p className="font-medium">Permissions to give it</p>
        <ul className="grid gap-1.5">
          {permissions.map((permission) => (
            <li key={permission.name} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span>
                <code className="rounded bg-background px-1.5 py-0.5 font-mono">
                  {permission.name}
                </code>
                {permission.level && `: ${permission.level}`}
              </span>
              <span className="text-muted-foreground">{permission.for}</span>
            </li>
          ))}
        </ul>
      </div>
      <p className="text-sm">
        Only machines that belong to this workspace's owners and admins take these jobs. Jobs of
        public repositories never run on machines.
      </p>
    </div>
  );
}

/** The CI file for a connected server, opened again later from its card. */
export function CiFileDialog({
  connection,
  onClose,
}: {
  connection: ForgeConnection;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <CiFileStep connection={connection} title="Set up a repository" onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}

function CiFileStep({
  connection,
  title,
  onClose,
}: {
  connection: ForgeConnection;
  title: string;
  onClose: () => void;
}) {
  const { files, how } = ciSetup(connection.forge);

  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{how}</DialogDescription>
      </DialogHeader>
      <div className="grid max-h-[60vh] min-w-0 gap-4 overflow-y-auto">
        {files.map((file) => (
          <CiFileBlock key={file.path} file={file} />
        ))}
      </div>
      <DialogFooter>
        <Button onClick={onClose}>Done</Button>
      </DialogFooter>
    </>
  );
}

function CiFileBlock({ file }: { file: CiFile }) {
  const { copied, copy } = useCopy(file.code);

  return (
    <div className="grid min-w-0 gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <code className="truncate text-xs text-muted-foreground">{file.path}</code>
        <Button
          variant="outline"
          size="sm"
          aria-label={`Copy ${file.path}`}
          onClick={() => void copy()}
        >
          {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <CodeBlock code={file.code} lang="yaml" fontSize={12} className="min-w-0" />
    </div>
  );
}

/** "acme on git.example.com" */
const where = (connection: ForgeConnection): ReactNode => (
  <span className="font-medium text-foreground">
    {scopeText(connection)} on {serverName(connection.serverUrl)}
  </span>
);

/** Swaps a connection's token for a new one that passes the same check. */
export function ReplaceForgeTokenDialog({
  connection,
  onClose,
  onReplaced,
}: {
  connection: ForgeConnection;
  onClose: () => void;
  onReplaced: (connection: ForgeConnection) => void;
}) {
  const [token, setToken] = useState("");
  const { pending, error, run } = useAction();

  function submit(event: FormEvent) {
    event.preventDefault();

    if (token.trim() && !pending)
      void run(async () => {
        onReplaced(await replaceForgeToken(connection.id, token.trim()));
        onClose();
      });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Replace the access token</DialogTitle>
          <DialogDescription>
            For {where(connection)}. The saved token stays in use until the new one passes a check.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid min-w-0 gap-4">
          <TokenField
            forge={connection.forge}
            scopeKind={connection.scope.kind}
            address={connection.serverUrl}
            token={token}
            onChange={setToken}
          />
          <Problem>{error}</Problem>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !token.trim()}>
              {pending ? "Checking…" : "Replace token"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Confirms before disconnecting a server. */
export function DisconnectForgeDialog({
  connection,
  onClose,
  onDisconnected,
}: {
  connection: ForgeConnection;
  onClose: () => void;
  onDisconnected: (webhookRemoved: boolean) => void;
}) {
  const { pending, error, run } = useAction();

  const confirm = () =>
    run(async () => {
      const { webhookRemoved } = await disconnectForge(connection.id);
      onDisconnected(webhookRemoved);
      onClose();
    });

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Disconnect this server?</DialogTitle>
          <DialogDescription>
            Jobs of {where(connection)} stop being routed, and its webhook and saved token are
            removed. Take the relay job out of its workflows first, or their jobs wait for an answer
            that doesn't come. Past jobs stay in History.
          </DialogDescription>
        </DialogHeader>
        <Problem>{error}</Problem>
        <DialogFooter>
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={pending} onClick={() => void confirm()}>
            {pending ? "Disconnecting…" : "Disconnect"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
