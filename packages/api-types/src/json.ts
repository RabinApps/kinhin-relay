/** A JSON value, as `JSON.parse` returns it and as an API body or a stored JSON column holds it. */
export type Json = string | number | boolean | null | Json[] | JsonObject;

/** A JSON object: a parsed body or column whose fields the reader checks before it uses them. */
export interface JsonObject {
  [key: string]: Json | undefined;
}
