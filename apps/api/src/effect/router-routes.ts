import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ROUTE_KEY } from "../durable-objects/router-line.ts";
import { ROUTE_TTL_MS, type Route } from "../routing/routing.ts";
import { alarmAt, forgetAll, listed, wakeAt } from "./durable-storage.ts";

// The routes the Router keeps, and when it looks at its waiting line again.

/** Looks for free slots again within `ms`, unless an earlier look is already set. */
export const wakeIn = Effect.fnUntraced(function* (ms: number) {
  const at = Date.now() + ms;
  const current = yield* alarmAt();
  const sooner = Effect.succeed(current === null || current > at);

  yield* wakeAt(at).pipe(Effect.when(sooner));
});

export const live = (now: number) => (route: Route) => now - route.createdAt <= ROUTE_TTL_MS;

/** Every route still kept, after dropping the expired ones. */
export const liveRoutes = Effect.fnUntraced(function* (now: number) {
  const rows = yield* listed<Route>(ROUTE_KEY);
  const fresh = live(now);
  const stale = (route: Route) => !fresh(route);

  const expired = [...rows].flatMap(([key, route]) =>
    Option.toArray(Option.map(Option.liftPredicate(route, stale), () => key)),
  );

  const anyExpired = Effect.succeed(expired.length > 0);

  // delete() takes at most 128 keys at a time.
  yield* forgetAll(expired.slice(0, 128)).pipe(Effect.when(anyExpired));

  return [...rows.values()].filter(fresh);
});
