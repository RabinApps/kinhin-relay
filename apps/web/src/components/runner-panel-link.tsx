import { Link, type LinkProps } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { CLOSED_PANELS } from "@/lib/panels";
import type { JsonObject } from "@kinhin-relay/api-types";

/** A search updater that opens a runner's panel at its default range, or with none closes it. */
// SAFETY: a Link's `search` is typed by the route it goes to, which "." leaves open; every
// page keeps its own params and these only add the panel's.
export const withRunner = (runner?: string) =>
  ((prev: JsonObject) => ({ ...prev, ...CLOSED_PANELS, runner })) as never;

/**
 * A link that opens a runner's panel over the page it's on. The panel is a search change
 * (`?runner=`), so there's nothing to preload.
 */
export function RunnerPanelLink({
  runner,
  ...props
}: { runner: string } & Omit<LinkProps, "to" | "from" | "search"> & {
    className?: string;
    children?: ReactNode;
    title?: string;
  }) {
  return <Link to="." search={withRunner(runner)} preload={false} resetScroll={false} {...props} />;
}
