// Native checks: small checks a PickRunner answers itself, with no VM and no billed minute. A job
// is a native check when its steps use a check action from RabinApps/kinhin-relay-actions, such as
// `uses: RabinApps/kinhin-relay-actions/checks/pr-title@v1`. The action also runs as an ordinary action, so
// the same job still works if it's pointed at any other runner.
//
// `checks/lint` runs the lint container (src/checks/lint-check.ts) on the job's commit with the tools in
// its `tools` input, so any workflow, including a workflow_dispatch one, can ask for a lint run on
// demand. The commit is read with the job's own GITHUB_TOKEN, so the repo needs no App that can
// read its code.

import { LINT_TOOLS } from "@kinhin-relay/lint-runner/protocol";
import { z } from "zod";
import type { FreeCheck as FreeCheckData } from "./free-checks.ts";
import { ContextValue, context, numeric, dictionary, text } from "../routing/pipeline-context.ts";
import type { JobAnnotation } from "../routing/runner-protocol.ts";
import { PRODUCT_NAME } from "@kinhin-relay/brand";

const CHECKS_REPO = "rabinapps/kinhin-relay-actions";
const CHECKS_PATH = "checks/";

const CheckName = z.enum(["pr-title", "lint"]);
const LintTool = z.enum(LINT_TOOLS);

export type CheckName = z.infer<typeof CheckName>;

// A literal in a step's template tokens: a bare string or a string token {type: 0, lit}.
const Literal = z.union([z.string(), z.object({ lit: z.string() }).transform(({ lit }) => lit)]);

// A step's `inputs` is a template mapping token: {type: 2, map: [{Key, Value}]}, where each key
// and value is a literal. An expression ({type: 3, expr}) or any other token can't be evaluated
// here, so it doesn't parse.
const LiteralInputs = z.object({
  map: z.array(
    z.object({
      Key: Literal.optional(),
      key: Literal.optional(),
      Value: Literal.optional(),
      value: Literal.optional(),
    }),
  ),
});

const optionalText = z.string().optional().catch(undefined);

// A step of the job message, as the runner's ActionStep JSON. Fields of another shape read as
// missing, so a step GitHub adds fields to still reads.
const JobStep = z
  .object({
    id: optionalText,
    name: Literal.optional().catch(undefined),
    displayName: Literal.optional().catch(undefined),
    reference: z
      .object({ name: optionalText, path: optionalText, ref: optionalText })
      .optional()
      .catch(undefined),
    inputs: ContextValue.optional(),
  })
  .catch({});

type JobStep = z.infer<typeof JobStep>;

const readSteps = (steps: ContextValue[] | undefined): JobStep[] | null =>
  steps ? steps.map((step) => JobStep.parse(step)) : null;

export interface CheckStep {
  check: CheckName;
  inputs: Record<string, string>;
}

// What a native job asks for: checks we can run, or checks we can't run here, with the reason the
// job fails with.
export type NativeJob =
  | { kind: "checks"; steps: CheckStep[] }
  | { kind: "unsupported"; reason: string };

// `annotations` go on the job when it completes, for a check that reports there.
export type CheckResult = ({ ok: true } | { ok: false; reason: string }) & {
  annotations?: JobAnnotation[];
};

// What a check needs from outside this module: lint runs in a container.
export interface CheckDeps {
  lint(
    target: { repo: string; headSha: string },
    tools: z.infer<typeof LintTool>[],
    paths: string[],
  ): Promise<CheckResult>;
  // Told each step's result as it finishes, by the step's place in the job.
  report?(step: number, result: CheckResult): void;
}

/**
 * Reads the job message's steps. A job with no kinhin-relay check step is not native (null). A job
 * with one must be all check steps with literal inputs, since a Worker can't run anything else.
 */
export function nativeJob(message: ContextValue[] | undefined): NativeJob | null {
  const steps = readSteps(message);

  if (!steps) return null;
  const parsed = steps.map((step) => ({ step, check: checkReference(step) }));

  if (parsed.every(({ check }) => check === null)) return null;

  const checks: CheckStep[] = [];

  for (const [index, { step, check }] of parsed.entries()) {
    if (check === null)
      return {
        kind: "unsupported",
        reason: `${PRODUCT_NAME} runs a job natively only when every step is a ${PRODUCT_NAME} check. Step ${index + 1} (${stepLabel(step)}) isn't, so move it to another job or route this job with the relay.`,
      };

    const name = CheckName.safeParse(check);

    if (!name.success)
      return {
        kind: "unsupported",
        reason: `${PRODUCT_NAME} doesn't run the \`${check}\` check natively yet.`,
      };
    const inputs = literalInputs(step.inputs);

    if (!inputs)
      return {
        kind: "unsupported",
        reason: `The \`${check}\` check takes only literal inputs when ${PRODUCT_NAME} runs it natively.`,
      };
    checks.push({ check: name.data, inputs });
  }

  return { kind: "checks", steps: checks };
}

/**
 * The verdict for a claimed job: null when it isn't native (route it as a pick), otherwise the
 * checks it ran and whether they passed. A job we can't run natively fails with the reason.
 */
export async function nativeVerdict(
  steps: ContextValue[] | undefined,
  contextData: ContextValue | undefined,
  deps: CheckDeps,
): Promise<{ checks: CheckName[]; result: CheckResult } | null> {
  const job = nativeJob(steps);

  if (!job) return null;

  if (job.kind === "unsupported") return { checks: [], result: { ok: false, reason: job.reason } };

  return {
    checks: job.steps.map((step) => step.check),
    result: await runChecks(job.steps, contextData, deps),
  };
}

async function runCheck(
  step: CheckStep,
  contextData: ContextValue | undefined,
  deps: CheckDeps,
): Promise<CheckResult> {
  switch (step.check) {
    case "lint": {
      const target = jobCommit(contextData);

      if (!target)
        return {
          ok: false,
          reason: `${PRODUCT_NAME} couldn't read this job's repository and commit.`,
        };
      const tools = parseList(step.inputs.tools);
      const unknown = tools.filter((tool) => !LintTool.safeParse(tool).success);

      if (tools.length === 0 || unknown.length > 0)
        return {
          ok: false,
          reason: `The lint check's \`tools\` input takes a list of: ${LINT_TOOLS.join(", ")}.${unknown.length ? ` Unknown: ${unknown.join(", ")}.` : ""}`,
        };

      return deps.lint(
        target,
        [...new Set(tools)].map((tool) => LintTool.parse(tool)),
        parseList(step.inputs.paths),
      );
    }

    case "pr-title": {
      const title = pullRequestTitle(contextData);

      if (title === null)
        return {
          ok: false,
          reason:
            "The pr-title check reads the pull request's title, so run it on pull_request events.",
        };

      return checkConventionalTitle(title, parseList(step.inputs.types));
    }
  }
}

/** Runs each check in order and stops at the first failure, keeping every step's annotations. */
export async function runChecks(
  steps: CheckStep[],
  contextData: ContextValue | undefined,
  deps: CheckDeps,
): Promise<CheckResult> {
  const annotations: JobAnnotation[] = [];

  const withAnnotations = (result: CheckResult): CheckResult =>
    annotations.length ? { ...result, annotations } : result;

  for (const [index, step] of steps.entries()) {
    const { annotations: found = [], ...result } = await runCheck(step, contextData, deps);
    deps.report?.(index, result);
    annotations.push(...found);

    if (!result.ok) return withAnnotations(result);
  }

  return withAnnotations({ ok: true });
}

// The types AGENTS.md allows, which are the Conventional Commits defaults from commitlint.
const DEFAULT_TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
];

const CONVENTIONAL = /^(?<type>[A-Za-z]+)(?:\([^()\r\n]+\))?!?: \S.*$/;
const EXAMPLE = "feat(api): add native checks";

/** Whether a title has the Conventional Commits shape `type(scope)!: description`. */
export function checkConventionalTitle(title: string, types: string[] = []): CheckResult {
  const allowed = types.length > 0 ? types : DEFAULT_TYPES;
  const match = CONVENTIONAL.exec(title.trim());

  if (!match?.groups)
    return {
      ok: false,
      reason: `The pull request title "${title}" isn't a Conventional Commit. Write it as type(scope): description, such as "${EXAMPLE}".`,
    };
  const type = match.groups.type;

  if (!allowed.includes(type))
    return {
      ok: false,
      reason: `The pull request title uses the type "${type}". Use one of: ${allowed.join(", ")}.`,
    };

  return { ok: true };
}

// `RabinApps/kinhin-relay-actions/checks/<name>` on any ref, or null for any other step.
function checkReference(step: JobStep): string | null {
  const { name, path } = step.reference ?? {};

  if (name?.toLowerCase() !== CHECKS_REPO || path === undefined) return null;
  const trimmed = path.replace(/^\/+|\/+$/g, "").toLowerCase();

  if (!trimmed.startsWith(CHECKS_PATH)) return null;
  const check = trimmed.slice(CHECKS_PATH.length);

  return check && !check.includes("/") ? check : null;
}

/** Each step's id and name in the job message, for the job's step list. */
export function jobSteps(message: ContextValue[] | undefined): { id?: string; name: string }[] {
  return (readSteps(message) ?? []).map((step) => ({ id: step.id, name: stepName(step) }));
}

// The name GitHub's runner gives a step: its `name:` from the workflow, or `Run owner/repo@ref`
// for an action. The step's own `name` field is an internal id, so it is never shown.
function stepName(step: JobStep) {
  if (step.displayName) return step.displayName;
  const { name, path, ref } = step.reference ?? {};

  if (name === undefined) return "Run step";
  const action = path ? `${name}/${path}` : name;

  return `Run ${action}${ref ? `@${ref}` : ""}`;
}

function stepLabel(step: JobStep) {
  const name = step.displayName ?? step.name;

  if (name) return name;
  const reference = step.reference;

  if (reference?.name !== undefined)
    return reference.path ? `${reference.name}/${reference.path}` : reference.name;

  return "a run step";
}

// The step's literal inputs, or null when any input is an expression.
function literalInputs(token: ContextValue | undefined): Record<string, string> | null {
  if (token === undefined || token === null) return {};
  const parsed = LiteralInputs.safeParse(token);

  if (!parsed.success) return null;
  const inputs: Record<string, string> = {};

  for (const pair of parsed.data.map) {
    const key = pair.Key ?? pair.key;
    const value = pair.Value ?? pair.value;

    if (key === undefined || value === undefined) return null;
    inputs[key] = value;
  }

  return inputs;
}

// `github.event.pull_request.title` from the job's PipelineContextData.
export function pullRequestTitle(contextData: ContextValue | undefined): string | null {
  const event = dictionary(context(contextData, "github")?.get("event"));
  const pullRequest = dictionary(event?.get("pull_request"));

  return text(pullRequest?.get("title")) ?? null;
}

/** The pull request number a job ran for, or null when its event isn't a pull request's. */
export function jobPullRequest(contextData: ContextValue | undefined): number | null {
  const event = dictionary(context(contextData, "github")?.get("event"));
  const pullRequest = dictionary(event?.get("pull_request"));
  const number = numeric(pullRequest?.get("number"));

  return Number.isSafeInteger(number) ? number : null;
}

/**
 * A native job's free check for the Usage and Activity savings: it stands in for one Actions job,
 * however many check steps it has. Named "Lint" when it lints, so it adds up with the Checks App's
 * lint runs. Null when the job ran no check (unsupported) or names no commit.
 */
export function nativeFreeCheck(
  checks: CheckName[],
  ok: boolean,
  contextData: ContextValue | undefined,
): { repository: string; check: Omit<FreeCheckData, "repository" | "repositoryId"> } | null {
  const commit = jobCommit(contextData);

  if (checks.length === 0 || !commit) return null;

  return {
    repository: commit.repo,
    check: {
      check: checks.includes("lint") ? "Lint" : "PR title",
      pullRequest: jobPullRequest(contextData),
      headSha: commit.headSha,
      conclusion: ok ? "success" : "failure",
      url: null,
    },
  };
}

// The job's repo and the commit to check: a pull request's head, so check runs land on the pull
// request, otherwise `github.sha`.
export function jobCommit(
  contextData: ContextValue | undefined,
): { repo: string; headSha: string } | null {
  const github = context(contextData, "github");
  const repo = text(github?.get("repository"));
  const event = dictionary(github?.get("event"));
  const head = dictionary(dictionary(event?.get("pull_request"))?.get("head"));
  const sha = text(head?.get("sha")) ?? text(github?.get("sha"));

  return repo?.includes("/") && sha ? { repo, headSha: sha } : null;
}

// Comma- or newline-separated, as commitlint-style actions take lists.
function parseList(value: string | undefined) {
  return (value ?? "")
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}
