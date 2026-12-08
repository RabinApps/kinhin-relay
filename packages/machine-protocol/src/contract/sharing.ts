import * as Schema from "effect/Schema";

/** Whose jobs a machine takes: only runs its owner started, or anyone's in its workspaces. */
export const Sharing = Schema.Literals(["only_me", "anyone"]).annotate({ identifier: "Sharing" });
