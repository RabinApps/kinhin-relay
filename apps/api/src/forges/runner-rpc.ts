// The protocol a Gitea or Forgejo runner speaks to its server: Connect RPC at /api/actions, here in
// its JSON encoding, where 64-bit numbers and enums are strings and bytes are base64.
import { z } from "zod";
import { call } from "./gitea-http.ts";

// The server shows it as the runner's version. The machine's own runner reports its own later.
const VERSION = "kinhin-relay";

export type TaskResult = "RESULT_SUCCESS" | "RESULT_FAILURE" | "RESULT_SKIPPED";

export interface StepEnd {
  result: TaskResult;
  logLines: number;
}

export interface RunnerCredentials {
  id: string;
  uuid: string;
  token: string;
}

const Registered = z.object({
  runner: z.object({ id: z.string(), uuid: z.string().min(1), token: z.string().min(1) }),
});

// The task also carries the job's secrets, which are never read or kept.
const Task = z.object({
  id: z.string(),
  workflowPayload: z.string(),
  context: z.object({
    repository: z.string(),
    run_id: z.string(),
    run_attempt: z.string().optional(),
    workflow: z.string().optional(),
    job: z.string().optional(),
    actor: z.string().optional(),
    triggering_actor: z.string().optional(),
  }),
});

export type Task = z.infer<typeof Task>;

const Fetched = z.object({ task: Task.nullish() });

interface Times {
  startedAt: string;
  stoppedAt: string;
}

type RunnerMessage =
  | { name: string; token: string; version: string; labels: string[]; ephemeral: true }
  | { tasksVersion: string }
  | { taskId: string; index: string; rows: { time: string; content: string }[]; noMore: true }
  | {
      state: Times & {
        id: string;
        result: TaskResult;
        steps: (Times & { id: string; result: TaskResult; logIndex: string; logLength: string })[];
      };
      outputs: Record<string, string>;
    };

/** The runner is gone from the server: its one job ended or was cancelled, or it was removed. */
export class RunnerGone extends Error {}

/** Registers a runner that takes one job with these labels, in whatever the token was made for. */
export async function registerRunner(
  serverUrl: string,
  registrationToken: string,
  { name, labels }: { name: string; labels: string[] },
): Promise<RunnerCredentials> {
  const { runner } = await rpc(serverUrl, "Register", Registered, {
    name,
    token: registrationToken,
    version: VERSION,
    labels,
    ephemeral: true,
  });

  return runner;
}

/** A registered runner's own calls. */
export class RunnerSession {
  readonly #serverUrl: string;
  readonly #headers: Record<string, string>;

  constructor(serverUrl: string, { uuid, token }: RunnerCredentials) {
    this.#serverUrl = serverUrl;
    this.#headers = { "x-runner-uuid": uuid, "x-runner-token": token };
  }

  /**
   * Claims a waiting job, or returns null when there is none. Version 0 asks for a look at the
   * queue even if nothing changed since the last ask.
   */
  async fetchTask(): Promise<Task | null> {
    const { task } = await rpc(
      this.#serverUrl,
      "FetchTask",
      Fetched,
      { tasksVersion: "0" },
      this.#headers,
    );

    return task ?? null;
  }

  /** Writes the job's whole log. */
  async writeLog(taskId: string, lines: string[]) {
    const time = new Date().toISOString();

    await this.#send("UpdateLog", {
      taskId,
      index: "0",
      rows: lines.map((content) => ({ time, content })),
      noMore: true,
    });
  }

  /** Ends the job. `steps` has a result for each of its steps, in order. */
  async finish(
    taskId: string,
    end: {
      result: TaskResult;
      startedAt: string;
      steps: StepEnd[];
      outputs: Record<string, string>;
    },
  ) {
    const times = { startedAt: end.startedAt, stoppedAt: new Date().toISOString() };

    await this.#send("UpdateTask", {
      state: {
        id: taskId,
        result: end.result,
        ...times,
        steps: end.steps.map(({ result, logLines }, index) => ({
          id: String(index),
          result,
          ...times,
          logIndex: "0",
          logLength: String(logLines),
        })),
      },
      outputs: end.outputs,
    });
  }

  #send(method: string, message: RunnerMessage) {
    return rpc(this.#serverUrl, method, z.unknown(), message, this.#headers);
  }
}

async function rpc<T>(
  serverUrl: string,
  method: string,
  answer: z.ZodType<T>,
  message: RunnerMessage,
  headers: Record<string, string> = {},
) {
  const reply = await call(serverUrl, `/api/actions/runner.v1.RunnerService/${method}`, answer, {
    method: "POST",
    json: message,
    headers: { "connect-protocol-version": "1", ...headers },
  });

  if (reply.status < 300 && reply.data !== null) return reply.data;
  const reason = reply.message.slice(0, 200);

  if (/unregistered runner|runner has been removed/i.test(reason)) throw new RunnerGone(reason);
  throw new Error(`Runner call ${method} failed with ${reply.status}: ${reason}`);
}
