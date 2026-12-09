import type { Json } from "@kinhin-relay/api-types";
import { z } from "zod";
// Readers for a job message's `contextData`: its expression contexts (github, inputs, ...) as the
// runner's PipelineContextData JSON. A dictionary is {t: 2, d: [{k, v}]}, a string is a bare JSON
// string or {s}, and a number is {t: 4, n}. Each reader parses only the level it reads, so a value
// of an unexpected shape reads as missing rather than failing the whole context.

/** Any JSON value from the context, not yet read. */
export type ContextValue = Json;

export const ContextValue: z.ZodType<Json> = z.json();

const Contexts = z.record(z.string(), ContextValue);
const Dictionary = z.object({ d: z.array(ContextValue) });
const Entry = z.object({ k: z.string(), v: ContextValue.optional() });
const Text = z.union([z.string(), z.object({ s: z.string() }).transform(({ s }) => s)]);
const Count = z.union([z.number(), z.object({ n: z.number() }).transform(({ n }) => n)]);

/** A top-level context, such as `github` or `inputs`, or null when it's missing. */
export function context(
  contextData: ContextValue | undefined,
  name: string,
): Map<string, ContextValue> | null {
  const contexts = Contexts.safeParse(contextData);

  return contexts.success ? dictionary(contexts.data[name]) : null;
}

export function dictionary(value: ContextValue | undefined): Map<string, ContextValue> | null {
  const parsed = Dictionary.safeParse(value);

  if (!parsed.success) return null;
  const entries = new Map<string, ContextValue>();

  for (const item of parsed.data.d) {
    const entry = Entry.safeParse(item);

    if (entry.success && entry.data.v !== undefined) entries.set(entry.data.k, entry.data.v);
  }

  return entries;
}

/** A string value, or undefined when the value is missing or isn't one. */
export function text(value: ContextValue | undefined): string | undefined {
  const parsed = Text.safeParse(value);

  return parsed.success ? parsed.data : undefined;
}

/** A number value, or one written as a string (GitHub sends ids both ways); NaN otherwise. */
export function numeric(value: ContextValue | undefined): number {
  const parsed = Count.safeParse(value);

  return parsed.success ? parsed.data : Number(text(value));
}
