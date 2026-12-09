import { stub } from "./test-stub.ts";

// A Durable Object's state for tests: storage in memory, with values copied in and out the way the
// real storage serializes them, and one alarm. `data` and `alarm()` let a test read and seed what
// the object stored. `extra` adds members of the state an object needs, such as a container.
export function memoryState(extra: { [K in keyof DurableObjectState]?: unknown } = {}) {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const clone = <T>(value: T): T => structuredClone(value);

  // put(key, value) or put({ key: value, ... }).
  async function put<T>(entries: string | { [key: string]: T }, value?: T) {
    if (entries instanceof Object)
      for (const [key, each] of Object.entries(entries)) data.set(key, clone(each));
    else data.set(entries, clone(value));
  }

  const storage = stub<DurableObjectStorage>({
    get: async (key: string) => clone(data.get(key)),
    put,
    delete: async (keys: string | string[]) => {
      let deleted = false;

      for (const key of [keys].flat()) deleted = data.delete(key) || deleted;

      return deleted;
    },
    list: async ({ prefix = "", limit = Infinity }: DurableObjectListOptions = {}) =>
      new Map(
        [...data]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, limit)
          .map(([key, value]) => [key, clone(value)]),
      ),
    deleteAll: async () => data.clear(),
    getAlarm: async () => alarm,
    setAlarm: async (at: number | Date) => {
      alarm = Number(at);
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  });

  const ctx = stub<DurableObjectState>({
    storage,
    waitUntil: () => {},
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    getWebSockets: () => [],
    ...extra,
  });

  return { data, alarm: () => alarm, ctx };
}
