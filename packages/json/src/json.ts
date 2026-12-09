/** A JSON value, as `JSON.parse` returns it and as an API body or a stored JSON column holds it. */
export type Json = string | number | boolean | null | Json[] | JsonObject;

/** A JSON object: a parsed body or column whose fields the reader checks before it uses them. */
export interface JsonObject {
  [key: string]: Json | undefined;
}

// Readers that tell a JSON value's type apart, for code without a schema library (the dashboard
// and the site keep zod out of their bundles). Each answers undefined for a value of another type.

/** A JSON string, or undefined. */
export const jsonText = (value: Json | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A JSON number, or undefined. */
export const jsonNumber = (value: Json | undefined): number | undefined =>
  typeof value === "number" ? value : undefined;

/** A JSON object (not an array), or undefined. */
export const jsonObject = (value: Json | undefined): JsonObject | undefined =>
  value instanceof Object && !Array.isArray(value) ? value : undefined;

/** A URL or JSON switch: true, 1, "1" or "true" turn it on. */
export const jsonFlag = (value: Json | undefined) =>
  value === true || value === 1 || value === "1" || value === "true";

/** A JSON array, or undefined. */
export const jsonList = (value: Json | undefined): Json[] | undefined =>
  Array.isArray(value) ? value : undefined;
