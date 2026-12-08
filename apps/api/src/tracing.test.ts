import { tracing } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { annotate, traced } from "./tracing.ts";

// The span every traced call gets, from the tests' stand-in for Workers tracing.
const active = tracing.getActiveSpan();

if (!active) throw new Error("the stand-in for Workers tracing always has a span");

const span = active;

beforeEach(() => {
  vi.spyOn(span, "setAttributes");
  vi.spyOn(span, "recordException");
  vi.spyOn(span, "setStatus");
});

afterEach(() => vi.restoreAllMocks());

describe("traced", () => {
  test("tags the span and returns the result", async () => {
    const result = await traced(
      "work",
      { "github.job_id": 42, "github.action": null },
      async () => "done",
    );

    expect(result).toBe("done");
    expect(span.setAttributes).toHaveBeenCalledWith({
      "github.job_id": 42,
      "github.action": undefined,
    });
  });

  test("marks the span as an error and rethrows", async () => {
    const error = new Error("boom");
    await expect(
      traced("work", {}, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).toHaveBeenCalledWith({ code: "error", message: "boom" });
  });
});

test("annotate tags the active span", () => {
  annotate({ "kinhin-relay.runner": "ubuntu-latest" });
  expect(span.setAttributes).toHaveBeenLastCalledWith({ "kinhin-relay.runner": "ubuntu-latest" });
});
