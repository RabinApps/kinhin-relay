// Labels columns hold the JSON array the app wrote. Raw SQL reads them as text.
import { z } from "zod";

// Stored labels are strings; anything else in the array is skipped.
const StoredLabels = z
  .array(z.string().nullable().catch(null))
  .transform((labels) => labels.filter((label) => label !== null));

/** Labels stored as a JSON array (a job's or a machine's), or none when the column holds anything else. */
export function parseStoredLabels(json: string | null): string[] {
  if (!json) return [];

  try {
    return StoredLabels.parse(JSON.parse(json));
  } catch {
    return [];
  }
}
