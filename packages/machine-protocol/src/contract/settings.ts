/**
 * A machine's settings, which Relay describes and the client draws as a form. GET answers a JSON
 * Schema for the form and the current values; PUT takes back the values that changed. A client
 * shows every property the schema lists, so an option Relay adds appears without a client release.
 *
 * Relay applies `sharing` and `workspaces` itself. The client applies the rest to its runners
 * (cache sizes, local network access) and reads them again on each connect.
 */
import * as Schema from "effect/Schema";
import { Sharing } from "./sharing.ts";

const Gb = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }));
const Days = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }));

/** The options only the client applies, as Relay stores them. */
export const ClientSettings = Schema.Struct({
  cacheGb: Schema.optionalKey(Gb),
  cacheTotalGb: Schema.optionalKey(Gb),
  cacheDays: Schema.optionalKey(Days),
  dockerCacheGb: Schema.optionalKey(Gb),
  localNetwork: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ClientSettings" });

export type ClientSettings = typeof ClientSettings.Type;

/** What the client applies when the owner hasn't set an option, matching GitHub's cache rules. */
export const CLIENT_SETTING_DEFAULTS = {
  cacheGb: 10,
  cacheTotalGb: 30,
  cacheDays: 7,
  dockerCacheGb: 10,
  localNetwork: false,
} as const;

/** Every setting's current value. */
export const MachineSettingsValues = Schema.Struct({
  sharing: Sharing,
  // The ids of the owner's workspaces the machine takes jobs in.
  workspaces: Schema.Array(Schema.String),
  cacheGb: Gb,
  cacheTotalGb: Gb,
  cacheDays: Days,
  dockerCacheGb: Gb,
  localNetwork: Schema.Boolean,
}).annotate({ identifier: "MachineSettingsValues" });

export type MachineSettingsValues = typeof MachineSettingsValues.Type;

/** The settings that change: any subset of the values. */
export const MachineSettingsUpdate = Schema.Struct({
  sharing: Schema.optionalKey(Sharing),
  workspaces: Schema.optionalKey(Schema.Array(Schema.String)),
  cacheGb: Schema.optionalKey(Gb),
  cacheTotalGb: Schema.optionalKey(Gb),
  cacheDays: Schema.optionalKey(Days),
  dockerCacheGb: Schema.optionalKey(Gb),
  localNetwork: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "MachineSettingsUpdate" });

export type MachineSettingsUpdate = typeof MachineSettingsUpdate.Type;

/**
 * The form and its values. `schema` is a JSON Schema (draft 2020-12) object whose properties are
 * the settings, each with a title, a description and its limits; `workspaces` lists the owner's
 * workspaces as the values it may hold.
 */
export const MachineSettings = Schema.Struct({
  schema: Schema.Record(Schema.String, Schema.Json),
  values: MachineSettingsValues,
}).annotate({ identifier: "MachineSettings" });

/** A workspace the owner can put the machine in, as the form offers it. */
export interface WorkspaceOption {
  readonly id: string;
  readonly name: string;
}

function workspaceChoice({ id, name }: WorkspaceOption) {
  return Schema.Literal(id).annotate({ title: name });
}

/**
 * The settings form as a JSON Schema (draft 2020-12): the values' shape, with a title, a
 * description and the limits of each setting, and the owner's workspaces as the choices for
 * `workspaces`.
 */
export function settingsForm(workspaces: readonly WorkspaceOption[]) {
  const choices = Schema.Union(workspaces.map(workspaceChoice));

  const form = Schema.Struct({
    sharing: Sharing.annotate({
      title: "Who can run jobs here",
      description:
        "Choose only_me to take only jobs from runs you started, or anyone to take jobs from everyone in the machine's workspaces.",
      default: "only_me",
    }),
    workspaces: Schema.Array(choices).annotate({
      title: "Workspaces",
      description: "The machine takes jobs from these workspaces.",
    }),
    cacheGb: Gb.annotate({
      title: "Tool cache per repository (GB)",
      description: "How much each repository's tool cache may hold between jobs. 0 turns it off.",
      default: CLIENT_SETTING_DEFAULTS.cacheGb,
    }),
    cacheTotalGb: Gb.annotate({
      title: "Total cache size (GB)",
      description: "How much every cache together may hold, Docker disks included.",
      default: CLIENT_SETTING_DEFAULTS.cacheTotalGb,
    }),
    cacheDays: Days.annotate({
      title: "Days to keep unused caches",
      description: "A cache no job used for this many days is cleared.",
      default: CLIENT_SETTING_DEFAULTS.cacheDays,
    }),
    dockerCacheGb: Gb.annotate({
      title: "Docker disk per repository (GB)",
      description: "How much each repository's Docker images and layers may hold. 0 turns it off.",
      default: CLIENT_SETTING_DEFAULTS.dockerCacheGb,
    }),
    localNetwork: Schema.Boolean.annotate({
      title: "Let jobs reach your local network",
      description: "When off, jobs reach the internet but not devices on your network.",
      default: CLIENT_SETTING_DEFAULTS.localNetwork,
    }),
  });

  const { schema } = Schema.toJsonSchemaDocument(form);

  return { $schema: "https://json-schema.org/draft/2020-12/schema", ...schema };
}
