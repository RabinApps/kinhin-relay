import type { ForgeConnection } from "@kinhin-relay/api-types";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PlusIcon, ServerIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { SectionBoundary } from "@/components/error-boundary";
import {
  CiFileDialog,
  ConnectForgeDialog,
  DisconnectForgeDialog,
  ReplaceForgeTokenDialog,
} from "@/components/forge-dialogs";
import { PageHeader } from "@/components/page-header";
import { GithubIcon } from "@/components/provider-logos";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { timeAgo } from "@/lib/activity";
import { errorText } from "@/lib/api";
import { authDisabled } from "@/lib/auth-client";
import { requireFlagRoute } from "@/lib/flags";
import { checkForge, listForgeConnections } from "@/lib/forge-connections";
import { FORGES, MIN_VERSIONS, scopeText, serverName } from "@/lib/forges";
import { canManage } from "@/lib/roles";
import type { Installation } from "@/lib/workspace";

export const Route = createFileRoute("/_authed/_workspace/settings/connections")({
  beforeLoad: requireFlagRoute("forges"),
  loader: listForgeConnections,
  component: ConnectionsPage,
});

const SAMPLE_INSTALLATION: Installation = {
  id: 1,
  accountLogin: "acme",
  accountType: "Organization",
  repositorySelection: "all",
  suspendedAt: null,
  settingsUrl: "https://github.com/organizations/acme/settings/installations/1",
};

type Notice = { ok: boolean; text: string };

function ConnectionsPage() {
  const { current } = Route.useRouteContext();
  const loaded = Route.useLoaderData();
  const [connections, setConnections] = useState(loaded.connections);
  const [connecting, setConnecting] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const manager = canManage(current.role);
  // Previews without an API have no installation, so they show a sample one.
  const installation = current.installations[0] ?? (authDisabled ? SAMPLE_INSTALLATION : undefined);

  const replace = (next: ForgeConnection) =>
    setConnections((all) => all.map((one) => (one.id === next.id ? next : one)));

  function disconnected({ id, serverUrl }: ForgeConnection, webhookRemoved: boolean) {
    setConnections((all) => all.filter((one) => one.id !== id));
    setNotice(
      webhookRemoved
        ? { ok: true, text: `Disconnected ${serverName(serverUrl)}.` }
        : {
            ok: false,
            text: `Disconnected ${serverName(serverUrl)}, but its webhook may still be there. Delete the one whose address ends in /api/forges/hooks/${id} in the server's webhook settings.`,
          },
    );
  }

  return (
    <section>
      <PageHeader
        className="max-w-3xl"
        title="Git servers"
        action={
          manager && (
            <Button
              size="sm"
              onClick={() => {
                setNotice(null);
                setConnecting(true);
              }}
            >
              <PlusIcon aria-hidden />
              Connect a server
            </Button>
          )
        }
      >
        The servers whose jobs this workspace routes. Connect a Gitea, Forgejo or GitLab server to
        run its jobs on your machines.
      </PageHeader>
      <div className="grid max-w-3xl gap-4">
        {notice && (
          <p
            role="status"
            className={
              notice.ok
                ? "text-sm text-muted-foreground"
                : "rounded-xl border px-4 py-3 text-sm break-words"
            }
          >
            {notice.text}
          </p>
        )}
        {installation && <GitHubCard installation={installation} />}
        {connections.map((connection) => (
          <SectionBoundary key={connection.id}>
            <ConnectionCard
              connection={connection}
              manager={manager}
              onChange={replace}
              onDisconnected={(webhookRemoved) => disconnected(connection, webhookRemoved)}
            />
          </SectionBoundary>
        ))}
        {connections.length === 0 && (
          <p className="rounded-xl border border-dashed px-4 py-6 text-sm text-muted-foreground">
            No Gitea, Forgejo or GitLab server is connected.{" "}
            {manager
              ? `You need ${MIN_VERSIONS}, and an access token for it.`
              : "An owner or admin can connect one."}
          </p>
        )}
      </div>
      {connecting && (
        <ConnectForgeDialog
          onClose={() => setConnecting(false)}
          onConnected={(connection) => setConnections((all) => [...all, connection])}
        />
      )}
    </section>
  );
}

/** A server's heading: its mark, address and what's connected, with the forge's name at the end. */
function ServerHeading({
  icon,
  title,
  detail,
  forge,
}: {
  icon: ReactNode;
  title: string;
  detail: string;
  forge: string;
}) {
  return (
    <CardHeader className="flex flex-row items-start justify-between gap-3 px-4">
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-0.5 text-muted-foreground">{icon}</span>
        <div className="grid min-w-0 gap-1">
          <CardTitle className="text-sm break-words">{title}</CardTitle>
          <p className="text-sm break-words text-muted-foreground">{detail}</p>
        </div>
      </div>
      <span className="shrink-0 text-sm text-muted-foreground">{forge}</span>
    </CardHeader>
  );
}

function GitHubCard({ installation }: { installation: Installation }) {
  const { accountLogin, repositorySelection, suspendedAt } = installation;

  return (
    <Card className="gap-3 py-4">
      <ServerHeading
        icon={<GithubIcon />}
        title="github.com"
        detail={`${accountLogin}, ${repositorySelection === "all" ? "all repos" : "selected repos"}`}
        forge="GitHub"
      />
      <CardContent className="grid gap-3 px-4 text-sm">
        {suspendedAt && <p className="text-destructive">The GitHub App is suspended.</p>}
        <div>
          <Button asChild size="sm" variant="outline">
            <Link to="/settings/github">GitHub settings</Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function ConnectionCard({
  connection,
  manager,
  onChange,
  onDisconnected,
}: {
  connection: ForgeConnection;
  manager: boolean;
  onChange: (connection: ForgeConnection) => void;
  onDisconnected: (webhookRemoved: boolean) => void;
}) {
  const [dialog, setDialog] = useState<"ci" | "token" | "disconnect" | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const { forge, serverUrl, version, tokenHint, webhook, lastEventAt, lastError } = connection;
  const { name } = FORGES[forge];
  const close = () => setDialog(null);

  const facts = [
    `Token ending ${tokenHint}`,
    lastEventAt ? `Last event ${timeAgo(lastEventAt)}` : "Waiting for the first event",
  ];

  async function check() {
    setPending(true);
    setNotice(null);

    try {
      const result = await checkForge(connection.id);
      onChange(result.connection);

      // A failed check's reason shows as the connection's last error.
      if (result.ok) setNotice({ ok: true, text: "The connection works." });
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
    } finally {
      setPending(false);
    }
  }

  return (
    <Card className="gap-3 py-4">
      <ServerHeading
        icon={<ServerIcon aria-hidden className="size-4" />}
        title={serverName(serverUrl)}
        detail={scopeText(connection)}
        forge={version ? `${name} ${version}` : name}
      />
      <CardContent className="grid gap-3 px-4 text-sm">
        <p className="text-muted-foreground">{facts.join(" · ")}</p>
        {lastError && <p className="text-destructive">{lastError}</p>}
        {!webhook && !lastError && (
          <p className="text-destructive">
            The server has no webhook for this workspace, so its jobs aren't routed.
            {manager && " Check again to add it."}
          </p>
        )}
        {manager && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => setDialog("ci")}>
              Set up a repository
            </Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => void check()}>
              {pending ? "Checking…" : "Check again"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => setDialog("token")}
            >
              Replace token
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => setDialog("disconnect")}
            >
              Disconnect
            </Button>
          </div>
        )}
        {notice && (
          <p role="status" className={notice.ok ? "text-muted-foreground" : "text-destructive"}>
            {notice.text}
          </p>
        )}
      </CardContent>
      {dialog === "ci" && <CiFileDialog connection={connection} onClose={close} />}
      {dialog === "token" && (
        <ReplaceForgeTokenDialog
          connection={connection}
          onClose={close}
          onReplaced={(next) => {
            onChange(next);
            setNotice({ ok: true, text: "Token replaced. The connection works." });
          }}
        />
      )}
      {dialog === "disconnect" && (
        <DisconnectForgeDialog
          connection={connection}
          onClose={close}
          onDisconnected={onDisconnected}
        />
      )}
    </Card>
  );
}
