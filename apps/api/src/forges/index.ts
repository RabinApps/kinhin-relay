import type { ForgeId } from "@kinhin-relay/machine-protocol";
import { forgejo } from "./forgejo.ts";
import { gitea } from "./gitea.ts";
import { gitlab } from "./gitlab.ts";
import type { Forge } from "./types.ts";

// The forges Relay speaks to besides GitHub. Each client adds its own entry.
const FORGES = new Map<ForgeId, Forge>([
  ["gitea", gitea],
  ["forgejo", forgejo],
  ["gitlab", gitlab],
]);

/** A forge by id. Throws for one this deploy has no client for. */
export function forgeOf(id: ForgeId): Forge {
  const forge = FORGES.get(id);

  if (!forge) throw new Error(`No client for ${id}`);

  return forge;
}

/** Adds a forge's client, or replaces it with a test's. Returns how to undo it. */
export function registerForge(forge: Forge) {
  const before = FORGES.get(forge.id);

  FORGES.set(forge.id, forge);

  return () => {
    if (before) FORGES.set(forge.id, before);
    else FORGES.delete(forge.id);
  };
}
