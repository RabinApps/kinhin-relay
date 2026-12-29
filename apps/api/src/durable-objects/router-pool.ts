import type { ForgeId } from "@kinhin-relay/machine-protocol";
import { type MachineRunners, machineRunnersOf } from "@kinhin-relay/runner-order";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { parseStoredLabels } from "../db/labels.ts";
import { matchLabels, runnerStatus, type GroupAccess } from "../github/github-runners.ts";
import type { GitHubRunner } from "../github/runners-api.ts";
import { inWorkspace } from "../machines/machines.ts";
import {
  machineGate,
  type MachineHealth,
  type MachineUnhealthy,
  unhealthyOf,
} from "../routing/machine-health.ts";
import {
  admits,
  type Candidate,
  fits as fitsLabels,
  isolatedLabels,
  machineCpus,
  machineLabels,
  type MachinePick,
  machineWant,
  mayReroute,
  needsOwnerAccess,
  type Rerun,
  runsIsolated,
  unavailableMachines,
  type Waiting,
} from "../routing/routing.ts";
import type { MachineStatus } from "./machine-session.ts";
import type { PickedJob } from "./router.ts";
import type { StoredRoute, WaitingJob } from "./router-line.ts";

// The plain parts of a machine pick (src/effect/router-pick.ts): which of the workspace's machines
// could take the job, and the route that holds the one chosen.

/** The workspace's machines a pick looks at, with each owner's GitHub account. */
export function workspaceMachines(db: Db, workspaceId: string) {
  return (
    db
      .select({
        id: schema.machine.id,
        name: schema.machine.name,
        os: schema.machine.os,
        arch: schema.machine.arch,
        isolatedOs: schema.machine.isolatedOs,
        isolatedArch: schema.machine.isolatedArch,
        cpuCores: schema.machine.cpuCores,
        vmCpus: schema.machine.vmCpus,
        pausedAt: schema.machine.pausedAt,
        source: schema.machine.source,
        installationId: schema.machine.installationId,
        githubRunnerId: schema.machine.githubRunnerId,
        githubRepositoryId: schema.machine.githubRepositoryId,
        routingLabel: schema.machine.routingLabel,
        githubLabels: schema.machine.githubLabels,
        sharing: schema.machine.sharing,
        ownerName: schema.user.name,
        ownerGithubId: schema.account.accountId,
        forges: schema.machine.forges,
        ownerRole: schema.workspaceMember.role,
      })
      .from(schema.machine)
      .leftJoin(schema.user, eq(schema.user.id, schema.machine.userId))
      .leftJoin(
        schema.workspaceMember,
        and(
          eq(schema.workspaceMember.userId, schema.machine.userId),
          eq(schema.workspaceMember.workspaceId, workspaceId),
        ),
      )
      // The owner's GitHub account, which `only_me` matches the job's starters against.
      .leftJoin(
        schema.account,
        and(
          eq(schema.account.userId, schema.machine.userId),
          eq(schema.account.providerId, "github"),
        ),
      )
      .where(
        and(
          // Its members' connected machines, wherever they enrolled them, and its own adopted
          // runners (#318). A connected machine can be in several workspaces, each with its own
          // Router, so reserve also takes the machine's own hold (MachineLink.reserve).
          inWorkspace(db, workspaceId),
          isNull(schema.machine.revokedAt),
          or(
            isNotNull(schema.machine.tokenHash),
            and(eq(schema.machine.source, "github"), isNotNull(schema.machine.routingLabel)),
          ),
        ),
      )
  );
}

export type PoolMachine = Awaited<ReturnType<typeof workspaceMachines>>[number];

/** A machine as the routing rules (src/routing/routing.ts) see it. */
export type PoolEntry = ReturnType<typeof poolEntry>;

/** What a pick is for: a re-run, a waiting job, or a narrowed Self-hosted step. */
export interface PickFor {
  rerun?: Rerun;
  waiting?: Waiting;
  only?: MachineRunners;
}

/**
 * The machines that may take the job at all. An org runner only serves its own org's repos, so a
 * runner added from another installation never fits, and a repo runner only serves its own repo.
 * An owner with two GitHub accounts linked would list a machine twice: its first row is kept. A
 * re-run or a waiting job keeps its `rr-<id>` label, which only a connected machine's minted
 * runner carries. A Self-hosted step narrowed to personal or shared runners sees only those.
 * A job on another forge only goes to machines that can run it (runsForge).
 */
export function fittingMachines(machines: PoolMachine[], job: PickedJob, pick: PickFor) {
  const seen = new Set<string>();

  return machines
    .filter((machine) => !seen.has(machine.id) && Boolean(seen.add(machine.id)))
    .filter((machine) => !pick.only || machineRunnersOf(machine) === pick.only)
    .filter((machine) => !job.forge || runsForge(machine, job.forge.id))
    .filter(
      (machine) =>
        machine.source !== "github" ||
        (!pick.rerun &&
          !pick.waiting &&
          machine.installationId === job.installationId &&
          (machine.githubRepositoryId === null || machine.githubRepositoryId === job.repositoryId)),
    );
}

/**
 * Whether a machine may take a connected server's jobs. Its client must run that forge's jobs, and
 * its owner must be an owner or admin of the workspace: Relay can't ask the server what a member
 * may read, and owners and admins hold the connection's token already.
 */
function runsForge(machine: PoolMachine, forge: ForgeId) {
  return (
    machine.source === "connect" &&
    (machine.forges ?? []).includes(forge) &&
    (machine.ownerRole === "owner" || machine.ownerRole === "admin")
  );
}

export function poolEntry(machine: PoolMachine) {
  return {
    id: machine.id,
    name: machine.name,
    labels:
      machine.source === "github"
        ? matchLabels(parseStoredLabels(machine.githubLabels))
        : machineLabels(machine),
    isolatedLabels: isolatedLabels(machine),
    ...machineCpus(machine),
    paused: machine.pausedAt !== null,
    sharing: machine.sharing,
    ownerGithubId: githubId(machine.ownerGithubId),
    ownerName: machine.ownerName,
  };
}

// Better Auth keeps a GitHub account's id as text.
function githubId(accountId: string | null): number | null {
  const id = Number(accountId);

  return accountId && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Paused machines can't be picked, so there's no need to ask for their live status. Nor for those
 * whose sharing won't take this job. A machine this Router already holds may still have a free
 * slot, so held ones are asked too (reserve counts them under the lock).
 */
export function admittedMachines(
  fits: PoolMachine[],
  pool: Map<string, PoolEntry>,
  job: PickedJob,
) {
  return fits.filter((machine) => machine.pausedAt === null && admits(pool.get(machine.id)!, job));
}

/**
 * How a machine's owner access is settled: a runner added from GitHub is the org's own, already
 * limited by its runner group, and a machine without the job's labels couldn't take it anyway.
 * `ask` when GitHub must say whether a connected machine's owner can read the repo.
 */
export function ownerAccessNeeded(machine: PoolMachine, entry: PoolEntry, job: PickedJob) {
  // Another forge's job got this far only for an owner's or admin's machine (runsForge).
  if (machine.source === "github" || job.forge || !needsOwnerAccess(entry, job))
    return "allowed" as const;

  if (!fitsLabels(entry, machineWant(job))) return "denied" as const;

  return "ask" as const;
}

/**
 * The admitted machines whose owner can read the repo and that aren't skipped for failing jobs in
 * setup, the skipped ones with the job's labels, and those due their trial job.
 */
export function healthyMachines(
  admitted: PoolMachine[],
  readable: (boolean | "rate_limited")[],
  health: Map<string, MachineHealth>,
  pool: Map<string, PoolEntry>,
  job: PickedJob,
  now: number,
) {
  const unhealthy: MachineUnhealthy[] = [];
  const trials = new Map<string, MachineHealth>();

  const live = admitted.filter((machine, index) => {
    if (readable[index] !== true) return false;
    const state = health.get(machine.id);
    const gate = machineGate(state, now);

    if (gate === "trial") trials.set(machine.id, state!);

    if (gate !== "skip") return true;
    const entry = pool.get(machine.id)!;

    if (fitsLabels(entry, machineWant(job))) unhealthy.push(unhealthyOf(state!, entry.name));

    return false;
  });

  return { live, unhealthy, trials };
}

/** A runner added from GitHub as a candidate, from its org's (or repo's) runner list. */
export function addedCandidate(
  machine: PoolMachine,
  entry: PoolEntry,
  orgRunners: { runners: GitHubRunner[]; access: Map<number, GroupAccess> } | undefined,
  repoRunners: GitHubRunner[] | undefined,
  job: PickedJob,
): Candidate {
  const { ownerName: _, ...base } = entry;
  // A repo runner has no runner group: it takes its own repo's jobs, which fits checked.

  const runner = (machine.githubRepositoryId === null ? orgRunners?.runners : repoRunners)?.find(
    (r) => r.id === machine.githubRunnerId,
  );

  return {
    ...base,
    ...runnerStatus(runner, runner && orgRunners?.access.get(runner.id), {
      id: job.repositoryId,
      private: job.private,
    }),
  };
}

/** A connected machine as a candidate, with its live status from its MachineLink. */
export function connectedCandidate(entry: PoolEntry, status: MachineStatus): Candidate {
  const { ownerName: _, ...base } = entry;

  return { ...base, ...status };
}

/**
 * Which candidates a pick tries first. A re-run tries the machine it ran on first, then any other
 * that fits. So does a retry, unless it's meant for another runner: then the machine it failed on
 * goes last.
 */
export function pickOrder(
  candidates: Candidate[],
  job: PickedJob,
  prior: StoredRoute | undefined,
  waitingNow: WaitingJob | undefined,
) {
  const failedOn = job.retry?.failedMachineId;
  const avoid = waitingNow?.avoid ?? (job.retry?.runner === "other" ? failedOn : undefined);
  const preferredId = prior?.machineId ?? (avoid ? undefined : failedOn);

  return [
    candidates.filter((c) => c.id === preferredId),
    candidates.filter((c) => c.id !== avoid),
    candidates.filter((c) => c.id === avoid),
  ];
}

/** Where a reserved route sends its job, and the route that holds the machine. */
export function reservedRoute({
  routeId,
  machine,
  job,
  now,
  jobId,
  attempt,
  routingLabel,
  waitingNow,
  host,
}: {
  routeId: string;
  machine: Candidate;
  job: PickedJob;
  now: number;
  jobId: number | undefined;
  attempt: { runAttempt?: number } | undefined;
  routingLabel: string | undefined;
  waitingNow: WaitingJob | undefined;
  host: { host: string | null; vm: string | null } | undefined;
}): StoredRoute {
  const isolated = runsIsolated(machine, machineWant(job), job.github);
  const os = host?.[isolated ? "vm" : "host"];

  const route: StoredRoute = {
    id: routeId,
    machineId: machine.id,
    machineName: machine.name,
    installationId: job.installationId,
    repo: job.repo,
    repositoryId: job.repositoryId,
    runId: job.runId,
    createdAt: now,
    // A re-run's or claimed waiting job is already queued, so it claims the route here.
    state: jobId === undefined ? "reserved" : "dispatched",
  };

  if (jobId !== undefined) route.jobId = jobId;

  if (job.forge) route.forge = job.forge;

  if (attempt?.runAttempt !== undefined) route.runAttempt = attempt.runAttempt;

  if (routingLabel) route.routingLabel = routingLabel;
  else route.job = job;

  if (waitingNow?.requeues) route.requeues = waitingNow.requeues;

  if (os) route.os = os;

  if (isolated) route.isolated = true;

  return route;
}

/**
 * Why no machine took the job, when reserve found none free: GitHub's API limit kept a machine
 * out, a re-run's machine is offline or paused (it could still be taken once one is back, so it
 * waits in line instead of being refused), every free one keeps failing jobs in setup, or what
 * unavailableMachines says.
 */
export function unpicked(
  pool: PoolEntry[],
  job: PickedJob,
  {
    rerun,
    rateLimited,
    unhealthy,
  }: { rerun?: Rerun; rateLimited: boolean; unhealthy: MachineUnhealthy[] },
): MachinePick {
  if (rateLimited) return { rateLimited: true };

  if (
    rerun &&
    pool.some((machine) => fitsLabels(machine, machineWant(job)) && admits(machine, job))
  )
    return { offline: true };

  if (unhealthy.length > 0) return { unhealthy };

  return unavailableMachines(pool, machineWant(job), job);
}

/**
 * Whether reserve must give up, checked again under the lock: another job may have taken a
 * re-run's route since, or another drain may have given the waiting job a machine.
 */
export function reserveBlocked(
  prior: StoredRoute | undefined,
  { rerun, waiting }: PickFor,
  waitingNow: WaitingJob | undefined,
) {
  return Boolean((rerun && !mayReroute(prior, rerun)) || (waiting && !waitingNow));
}
