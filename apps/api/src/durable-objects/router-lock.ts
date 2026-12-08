import * as Effect from "effect/Effect";
import { call } from "../effect/call.ts";
import { RouterHost } from "../effect/router.ts";
import { runInObject } from "./run-effect.ts";

/**
 * Runs `work` with no other request let into the Router meanwhile, as reserve and the waiting line
 * need: the choice and the write it leads to happen together.
 */
export function exclusively<A, E, R>(work: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const host = yield* RouterHost;
    const context = yield* Effect.context<R>();
    const provided = work.pipe(Effect.provide(context));

    return yield* call(() => host.exclusive(() => runInObject(provided)));
  });
}

/**
 * A way to run Effect work from a promise callback, such as the runner order walk's checks
 * (decideRoute), with the context the calling Effect has. The work still runs in the object
 * (runInObject), so it keeps the input gate.
 */
export function promiser<R>() {
  return Effect.gen(function* () {
    const context = yield* Effect.context<R>();

    return <A, E>(work: Effect.Effect<A, E, R>) => runInObject(work.pipe(Effect.provide(context)));
  });
}
