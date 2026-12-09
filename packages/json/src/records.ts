/** Whether `value` is one of `options`, narrowing it to their type. */
export const isOneOf = <const Option extends string | number>(
  options: readonly Option[],
  value: string | number | null | undefined,
): value is Option => options.some((option) => option === value);

/** A constant record's keys, typed as its key union. */
export function keysOf<Key extends string, Value>(record: { readonly [K in Key]?: Value }): Key[] {
  // SAFETY: callers pass records built from literals, whose own keys are exactly Key.
  return Object.keys(record) as Key[];
}

/** A constant record's entries, typed by its key union. */
export function entriesOf<Key extends string, Value>(record: {
  readonly [K in Key]?: Value;
}): [Key, Value][] {
  // SAFETY: callers pass records built from literals, whose own keys are exactly Key.
  return Object.entries(record) as [Key, Value][];
}

/** A record with an entry for each of `keys`, its value worked out from the key. */
export function recordOf<const Key extends string, Value>(
  keys: readonly Key[],
  value: (key: Key) => Value,
): Record<Key, Value> {
  // SAFETY: the entries are one per key in `keys`, which is every key the record type has.
  return Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<Key, Value>;
}

/** Whether `key` is one of `record`'s own keys, narrowing it to the record's key type. */
export const hasKey = <Table extends object>(
  record: Table,
  key: string | number,
): key is Extract<keyof Table, string | number> => Object.hasOwn(record, key);
