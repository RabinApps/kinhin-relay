// A machine's settings as one form the client draws (@kinhin-relay/machine-protocol/contract,
// settings.ts): who can run jobs on it and its workspaces, which Relay applies, and the options
// the client applies to its runners, kept in machine.client_settings. Only an owned machine has
// settings, and changes are logged as its owner's, since the token lives on their computer.
import { AppError } from "@kinhin-relay/errors";
import {
  CLIENT_SETTING_DEFAULTS,
  type MachineSettingsUpdate,
  settingsForm,
} from "@kinhin-relay/machine-protocol/contract";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import {
  addMachinesToWorkspace,
  removeMachineFromWorkspace,
  setMachineSharing,
  userWorkspaces,
} from "./machines.ts";

type Machine = typeof schema.machine.$inferSelect;

type OwnedMachine = Machine & { userId: string };

function owned(machine: Machine): OwnedMachine {
  if (!machine.userId) throw new AppError("MACHINE_NOT_OWNED");

  return { ...machine, userId: machine.userId };
}

// The owner's workspaces, and the ones among them the machine takes jobs in.
async function placement(db: Db, machine: OwnedMachine) {
  const [mine, rows] = await Promise.all([
    userWorkspaces(db, machine.userId),
    db
      .select({ workspaceId: schema.machineWorkspace.workspaceId })
      .from(schema.machineWorkspace)
      .where(eq(schema.machineWorkspace.machineId, machine.id)),
  ]);

  const listed = new Set(rows.map((row) => row.workspaceId));

  return { mine, current: mine.filter((w) => listed.has(w.id)).map((w) => w.id) };
}

/** The settings form and the machine's current values. */
export async function machineSettings(db: Db, found: Machine) {
  const machine = owned(found);
  const { mine, current } = await placement(db, machine);

  return {
    schema: settingsForm(mine.map(({ id, name }) => ({ id, name }))),
    values: {
      sharing: machine.sharing,
      workspaces: current,
      ...CLIENT_SETTING_DEFAULTS,
      ...machine.clientSettings,
    },
  };
}

/** Applies the settings that changed, then answers as machineSettings does. */
export async function updateMachineSettings(db: Db, found: Machine, update: MachineSettingsUpdate) {
  const machine = owned(found);
  const { sharing, workspaces, ...client } = update;

  if (workspaces) await placeMachine(db, machine, workspaces);

  if (sharing && sharing !== machine.sharing)
    await setMachineSharing(db, machine.id, sharing, { userId: machine.userId, via: "cli" });

  const clientSettings = { ...machine.clientSettings, ...client };

  if (Object.keys(client).length > 0)
    await db
      .update(schema.machine)
      .set({ clientSettings })
      .where(eq(schema.machine.id, machine.id));

  return machineSettings(db, {
    ...machine,
    sharing: sharing ?? machine.sharing,
    clientSettings,
  });
}

// Puts the machine in exactly these of its owner's workspaces: at least one when they have any.
async function placeMachine(db: Db, machine: OwnedMachine, wanted: readonly string[]) {
  const { mine, current } = await placement(db, machine);
  const picked = new Set(wanted);

  if ([...picked].some((id) => !mine.some((workspace) => workspace.id === id)))
    throw new AppError("NOT_A_MEMBER");

  if (picked.size === 0 && mine.length > 0)
    throw new AppError("INVALID_REQUEST", { message: "Choose at least one workspace." });

  for (const workspaceId of picked)
    if (!current.includes(workspaceId))
      await addMachinesToWorkspace(db, {
        userId: machine.userId,
        workspaceId,
        machineIds: [machine.id],
      });

  for (const workspaceId of current)
    if (!picked.has(workspaceId))
      await removeMachineFromWorkspace(db, machine, workspaceId, machine.userId);
}
