// What tests get for `cloudflare:workers`, which only exists inside workerd (vitest.config.ts).
// Only what the code uses; a test that needs more can still vi.mock the module.

// `State` and `Context` stand for the runtime's DurableObjectState and ExecutionContext: the apps
// compile against workers-types, and this file only stands in for them at run time.
export class DurableObject<Env = unknown, State = never> {
  readonly ctx: State;
  readonly env: Env;
  constructor(ctx: State, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WorkflowEntrypoint<Env = unknown, Context = never> {
  protected readonly ctx: Context;
  protected readonly env: Env;
  constructor(ctx: Context, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

const span = {
  setAttribute: () => span,
  setAttributes: () => span,
  setStatus: () => span,
  updateName: () => span,
  recordException() {},
};

export const tracing = {
  enterSpan: <T>(_name: string, callback: (s: typeof span) => T) => callback(span),
  getActiveSpan: () => span,
};

// The Worker's bindings at module scope. Tests pass their own env to handlers instead.
export const env = {};
