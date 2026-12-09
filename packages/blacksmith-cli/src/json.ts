// The JSON readers from @kinhin-relay/json, copied: the container runs src/ with node alone, so it
// can't import a workspace package. Each answers undefined for a value of another type.

/** A JSON value, as `JSON.parse` returns it. */
export type Json = string | number | boolean | null | Json[] | JsonObject;

/** A JSON object, whose fields the reader checks before it uses them. */
export interface JsonObject {
  [key: string]: Json | undefined;
}

/** A JSON string, or undefined. */
export const jsonText = (value: Json | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A JSON object (not an array), or undefined. */
export const jsonObject = (value: Json | undefined): JsonObject | undefined =>
  value instanceof Object && !Array.isArray(value) ? value : undefined;

/** A JSON array, or undefined. */
export const jsonList = (value: Json | undefined): Json[] | undefined =>
  Array.isArray(value) ? value : undefined;
