// A page's range and filters live in its URL, so a view can be linked to. Each is left out of the
// URL while it's at its default, so a plain link shows the page as it always has.
import { useNavigate } from "@tanstack/react-router";
import { type RangeOptions, rangeOrDaysParam, type TimeRange } from "./time-range";
import { isOneOf, type Json, type JsonObject, jsonText } from "@kinhin-relay/api-types";

/** `?days=` when it's one of the page's ranges other than its default. */
export function rangeParam(value: Json | undefined, ranges: readonly number[], fallback: number) {
  const days = Number(value);

  return ranges.includes(days) && days !== fallback ? days : undefined;
}

/** A choice from the URL when it's one of `options` other than the first, the default. */
export function optionParam<V extends string>(value: Json | undefined, options: readonly V[]) {
  const choice = jsonText(value);

  return isOneOf(options.slice(1), choice) ? choice : undefined;
}

/** Free text from the URL, such as a repo or a search, when there is any. */
export const textParam = (value: Json | undefined) => jsonText(value)?.trim() || undefined;

/**
 * Sets some of the page's params, keeping the rest. A filter change replaces the history entry, so
 * the back button leaves the page rather than stepping through each choice.
 */
export function useSetSearch<S>() {
  const navigate = useNavigate();

  return (patch: Partial<S>) =>
    void navigate({
      to: ".",
      // SAFETY: navigate types `search` by the route it goes to, which "." leaves open; S is the
      // search type of the page that calls this hook, and the update keeps it whole.
      search: ((prev: S) => ({ ...prev, ...patch })) as never,
      replace: true,
      // The page stays where it is: only part of it changes.
      resetScroll: false,
    });
}

/** The value to put in the URL: nothing for the default. */
export const unlessDefault = <V>(value: V, fallback: V) => (value === fallback ? undefined : value);

/** A report page's `?range=` (an older link's `?days=` still works), left out at its default. */
export type RangeSearch = { range?: TimeRange };

/** How a report page reads and writes its `?range=`: `options` it offers, `fallback` its default. */
export function rangeSearch(options: RangeOptions, fallback: TimeRange) {
  return {
    validateSearch: (search: JsonObject): RangeSearch => ({
      range: rangeOrDaysParam(search.range, search.days, options, fallback),
    }),
    rangeOf: (search: RangeSearch) => search.range ?? fallback,
    toSearch: (range: TimeRange): RangeSearch => ({ range: unlessDefault(range, fallback) }),
  };
}

/** A Select's change handler that passes on only one of `options`, typed as them. */
export const onChoice =
  <const Option extends string>(options: readonly Option[], choose: (value: Option) => void) =>
  (value: string) => {
    if (isOneOf(options, value)) choose(value);
  };
