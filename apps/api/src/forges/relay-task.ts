import { PRODUCT_NAME } from "@kinhin-relay/brand";
// Reads what a claimed relay job asks for out of the workflow the server sends its runner.
import { parse } from "yaml";
import { z } from "zod";
import type { Task } from "./runner-rpc.ts";
import type { RelayRequest } from "./types.ts";

// Anything but plain text, such as a list, reads as undefined.
const PlainText = z
  .union([z.string(), z.number(), z.boolean(), z.null()])
  .transform((value) => String(value ?? ""))
  .optional()
  .catch(undefined);

const Step = z.object({
  id: z.string().optional(),
  uses: z.string().optional(),
  with: z.record(z.string(), PlainText).nullish(),
});

const Workflow = z.object({
  name: z.string().nullish(),
  jobs: z.record(
    z.string(),
    z.object({
      name: z.string().nullish(),
      steps: z.array(Step).nullish(),
      outputs: z.record(z.string(), PlainText).nullish(),
    }),
  ),
});

// The relay action on any server and any ref, so a mirror of it works too. Its checks live in
// folders of the same repository and aren't relays.
const RELAY_ACTION = /(?:^|\/)kinhin-relay-actions(?:\.git)?(?:@|$)/i;

export interface RelayTask {
  /** What to ask, or why the job can't be answered. */
  ask: { request: RelayRequest } | { error: string };
  /** How many steps the job has, and which one is the relay (the first when none is). */
  steps: number;
  relayStep: number;
  /** The job's outputs that carry the runner. */
  outputNames: string[];
}

export function readRelayTask(task: Task): RelayTask {
  const workflow = readWorkflow(task.workflowPayload);
  // The server sends a workflow with only the claimed job in it.
  const [key, job] = Object.entries(workflow?.jobs ?? {})[0] ?? [];
  const steps = job?.steps ?? [];
  const found = steps.findIndex((step) => RELAY_ACTION.test(step.uses ?? ""));
  const step = steps[found];
  const at = { steps: steps.length, relayStep: Math.max(found, 0) };

  if (!key || !job || !step)
    return {
      ...at,
      outputNames: [],
      ask: {
        error: `This job runs on ${PRODUCT_NAME} but has no step that uses RabinApps/kinhin-relay-actions. Add that step, or change the job's runs-on.`,
      },
    };
  const inputs = readInputs(step.with ?? {});
  const { context } = task;

  return {
    ...at,
    outputNames: outputNames(job.outputs ?? {}, step.id),
    ask:
      "error" in inputs
        ? inputs
        : {
            request: {
              repo: context.repository,
              runExternalId: context.run_id,
              runAttempt: Math.max(1, Number(context.run_attempt) || 1),
              workflow: workflow?.name || context.workflow || null,
              jobName: job.name || key,
              inputs: inputs.values,
              startedBy: context.triggering_actor || context.actor || null,
            },
          },
  };
}

function readWorkflow(payload: string) {
  try {
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));

    return Workflow.safeParse(parse(new TextDecoder().decode(bytes))).data ?? null;
  } catch {
    return null;
  }
}

function readInputs(
  given: Record<string, string | undefined>,
): { values: Record<string, string> } | { error: string } {
  const values: Record<string, string> = {};

  for (const [name, text] of Object.entries(given)) {
    if (text === undefined)
      return { error: `The relay step's "${name}" input must be plain text.` };

    if (text.includes("${{"))
      return {
        error: `The relay step's "${name}" input is an expression (${text}), which Relay can't read here. Write the value itself in the workflow.`,
      };
    values[name.toLowerCase()] = text;
  }

  return { values };
}

// Jobs that need the relay read the outputs the job declares, so the runner goes under each name
// that points at the relay step's output. `runner` is always there.
function outputNames(outputs: Record<string, string | undefined>, stepId: string | undefined) {
  const names = new Set(["runner"]);

  for (const [name, value] of Object.entries(outputs)) {
    const from = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.runner\s*\}\}$/.exec(value?.trim() ?? "");

    if (from && from[1] === stepId) names.add(name);
  }

  return [...names];
}
