import { PRODUCT_NAME } from "@kinhin-relay/brand";
// Answers a GitLab relay job by acting as the runner that takes it: Relay registers a runner for
// the job's project, asks for a job with it, and ends that job with the answer. Nothing in the job's
// script runs. The chosen runner tag goes back as a dotenv report (KINHIN_RUNNER), which the
// pipeline's trigger job passes to the child pipeline as the tag its jobs ask for.
import { z } from "zod";
import { KINHIN_RELAY_LABEL } from "../routing/labels.ts";
import { answered, type GitLabApi } from "./gitlab-api.ts";
import type { ForgeJob, RelayAnswer, RelayRequest } from "./types.ts";
import { readText } from "./read-text.ts";

const CLAIM_WAIT_MS = 10_000;
const CLAIM_RETRY_MS = 1_000;

// GitLab gives a job to whoever asks as soon as it answers, so giving up early on a slow server
// would leave the job running with nobody to end it.
const CLAIM_TIMEOUT_MS = 30_000;

// What the job's variables start with: KINHIN_MACHINE is the input `machine`.
const INPUT_PREFIX = "KINHIN_";

// GitLab fails a job given to a runner that lacks a feature it uses, so this names each one it
// checks for (Ci::Build::RUNNER_FEATURES). A merge request's jobs all use `refspecs`.
const FEATURES = Object.fromEntries(
  [
    "variables",
    "image",
    "services",
    "artifacts",
    "cache",
    "upload_multiple_artifacts",
    "upload_raw_artifacts",
    "refspecs",
    "artifacts_exclude",
    "multi_build_steps",
    "return_exit_code",
    "fallback_cache_keys",
    "job_inputs",
  ].map((feature) => [feature, true]),
);

export const RunnerDetails = z.object({ id: z.number(), token: z.string().min(1) });

const ClaimedJob = z.object({
  id: z.number(),
  token: z.string().min(1),
  variables: z.array(z.object({ key: z.string(), value: z.string().nullish() })).default([]),
});

type ClaimedJob = z.infer<typeof ClaimedJob>;

/** Registers a runner that takes this project's jobs with this one tag. */
export const registerRunner = (
  api: GitLabApi,
  projectId: string,
  { name, tag }: { name: string; tag: string },
) =>
  api.read(RunnerDetails, "/v4/user/runners", {
    method: "POST",
    json: {
      runner_type: "project_type",
      project_id: Number(projectId),
      description: name,
      tag_list: [tag],
      run_untagged: false,
      // Keeps a maintainer from lending it to another project.
      locked: true,
      // Takes jobs on protected and unprotected branches.
      access_level: "not_protected",
    },
  });

export async function deleteRunner(api: GitLabApi, id: string) {
  try {
    await api.send("DELETE", `/v4/runners/${encodeURIComponent(id)}`);
  } catch (error) {
    if (!answered(error, 404)) throw error;
  }
}

/** ForgeClient.answerRelayJob. `describe` reads what the claimed job asks from the server. */
export async function answerRelayJob(
  api: GitLabApi,
  job: ForgeJob,
  relay: {
    isQueued: () => Promise<boolean>;
    describe: (jobId: number) => Promise<Omit<RelayRequest, "inputs">>;
    decide: (request: RelayRequest) => Promise<RelayAnswer>;
  },
): Promise<"answered" | "none"> {
  const runner = await registerRunner(api, job.repo.externalId, {
    name: PRODUCT_NAME,
    tag: KINHIN_RELAY_LABEL,
  });

  try {
    const claimed = await claimJob(api, runner, job.repo.externalId, relay.isQueued);

    if (!claimed) return "none";
    let answer: RelayAnswer;

    try {
      const asked = await relay.describe(claimed.id);

      answer = await relay.decide({ ...asked, inputs: relayInputs(claimed) });
    } catch (error) {
      // The job is Relay's now, so nobody else would end it.
      await endJob(api, claimed, {
        error: `${PRODUCT_NAME} had a problem answering this job. Retry it.`,
      }).catch(() => {});
      throw error;
    }

    await endJob(api, claimed, answer);

    return "answered";
  } finally {
    await deleteRunner(api, String(runner.id));
  }
}

async function claimJob(
  api: GitLabApi,
  runner: z.infer<typeof RunnerDetails>,
  projectId: string,
  isQueued: () => Promise<boolean>,
): Promise<ClaimedJob | null> {
  const giveUpAt = Date.now() + CLAIM_WAIT_MS;

  do {
    try {
      const response = await api.send("POST", "/v4/jobs/request", {
        auth: {},
        json: { token: runner.token, info: { name: "kinhin-relay", features: FEATURES } },
        timeoutMs: CLAIM_TIMEOUT_MS,
      });

      if (response.status === 201) return ClaimedJob.parse(JSON.parse(await readText(response)));
      await response.body?.cancel();
    } catch (error) {
      // 409: another runner was taking a job at the same moment, so ask again.
      if (!answered(error, 409)) {
        await cancelLostJobs(api, runner.id, projectId).catch(() => {});
        throw error;
      }
    }

    if (!(await isQueued())) return null;
    await new Promise((resolve) => setTimeout(resolve, CLAIM_RETRY_MS));
  } while (Date.now() < giveUpAt);

  return null;
}

/**
 * Cancels a job GitLab gave this runner in an answer that never arrived. Only that answer has the
 * token to end it, so it would run until GitLab gives up on it an hour later.
 */
async function cancelLostJobs(api: GitLabApi, runnerId: number, projectId: string) {
  const running = await api.read(
    z.array(z.object({ id: z.number(), runner: z.object({ id: z.number() }).nullish() })),
    `/v4/projects/${projectId}/jobs?scope[]=running&per_page=100`,
  );

  for (const { id, runner } of running)
    if (runner?.id === runnerId)
      await api.send("POST", `/v4/projects/${projectId}/jobs/${id}/cancel`);
}

/** The KINHIN_ variables, by lowercase name. GitLab lists the ones that win last. */
const relayInputs = ({ variables }: ClaimedJob) =>
  Object.fromEntries(
    variables
      .filter(({ key }) => key.startsWith(INPUT_PREFIX) && key.length > INPUT_PREFIX.length)
      .map(({ key, value }) => [key.slice(INPUT_PREFIX.length).toLowerCase(), value ?? ""]),
  );

// Letters, digits, spaces and the punctuation runner tags use. The tag goes into a dotenv file and
// from there through GitLab's variable expansion, so a line break or a `$` must never get in.
const SAFE_TAG = /^[A-Za-z0-9](?:[A-Za-z0-9 _.:/@+-]{0,253}[A-Za-z0-9])?$/;

const checkedAnswer = (answer: RelayAnswer): RelayAnswer =>
  "error" in answer || SAFE_TAG.test(answer.runner)
    ? answer
    : {
        error: `${JSON.stringify(answer.runner)} can't be used as a runner tag. Use letters, digits, spaces and _ . : / @ + -`,
      };

/** Writes the answer to the job's log, uploads the chosen tag and ends the job. */
async function endJob(api: GitLabApi, job: ClaimedJob, given: RelayAnswer) {
  const answer = checkedAnswer(given);
  const auth = { "job-token": job.token };

  try {
    await writeLog(
      api,
      job,
      "error" in answer ? `ERROR: ${answer.error}` : `This job runs on ${answer.runner}.`,
    );

    if ("runner" in answer) {
      const form = new FormData();

      form.set("file", await gzip(`KINHIN_RUNNER=${answer.runner}\n`), "kinhin-relay.env.gz");
      await api.send(
        "POST",
        `/v4/jobs/${job.id}/artifacts?artifact_type=dotenv&artifact_format=gzip`,
        { auth, body: form },
      );
    }

    await api.send("PUT", `/v4/jobs/${job.id}`, {
      auth: {},
      json: {
        token: job.token,
        ...("error" in answer
          ? { state: "failed", failure_reason: "script_failure", exit_code: 1 }
          : { state: "success" }),
      },
    });
  } catch (error) {
    // The job is already over: someone canceled it while Relay was choosing.
    if (!answered(error, 403)) throw error;
  }
}

async function writeLog(api: GitLabApi, job: ClaimedJob, message: string) {
  const line = message.replaceAll(/\p{Cc}+/gu, " ");
  const log = new TextEncoder().encode(`${line}\n`);

  await api.send("PATCH", `/v4/jobs/${job.id}/trace`, {
    auth: { "job-token": job.token },
    headers: { "content-type": "text/plain", "content-range": `0-${log.length - 1}` },
    body: log,
  });
}

const gzip = (text: string) =>
  new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
