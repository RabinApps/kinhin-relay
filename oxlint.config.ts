import { defineConfig } from "oxlint";
import {
  agentToolIgnorePatterns,
  effectRules,
  observabilityRules,
  recommended,
} from "oxlint-plugin-solzero/config";

// Code that has moved to Effect v4: the Effect composition and observability rules apply in full.
const effectFiles = [
  "apps/webhooks/src/api.ts",
  "apps/webhooks/src/index.ts",
  "apps/webhooks/src/ingress.ts",
  "apps/api/src/effect/**",
  "packages/machine-protocol/src/contract/**",
];

// Every directory written before the solzero rules applied.
const inheritedFiles = [
  "apps/agents/**",
  "apps/api/**",
  "apps/site/**",
  "apps/web/**",
  "apps/webhooks/**/*.test.ts",
  "packages/access/**",
  "packages/activity/**",
  "packages/api-types/**",
  "packages/blacksmith-cli/**",
  "packages/email/**",
  "packages/errors/**",
  "packages/github-webhooks/**",
  "packages/lint-runner/**",
  "packages/log/**",
  "packages/machine-protocol/**",
  "packages/posthog-proxy/**",
  "packages/providers/**",
  "packages/runner-order/**",
  "tests/**",
  "scripts/**",
];

export default defineConfig({
  extends: [recommended],
  // A disable comment that suppresses nothing fails lint, so stale suppressions cannot pile up.
  options: { reportUnusedDisableDirectives: "error" },
  plugins: ["unicorn", "typescript", "oxc", "react", "import"],
  ignorePatterns: [
    ...agentToolIgnorePatterns,
    "**/node_modules/**",
    "**/dist/**",
    "**/coverage/**",
    "**/.alchemy/**",
    "**/*.gen.ts",
    "**/*.d.ts",
  ],
  rules: {
    "import/no-cycle": ["error", { ignoreTypes: true }],
  },
  overrides: [
    {
      // Migration debt: these modules were written before the solzero rules applied. The
      // Effect v4 rewrite (docs/migration.md) replaces them module by module, and each
      // module drops out of this list as it moves. New code (packages/infra and any new package)
      // gets every rule.
      files: inheritedFiles,
      rules: {
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/require-safety-comment-for-type-assertion": "off",
      },
    },
    {
      // These Durable Object tests still fake the GitHub and routing modules each object calls.
      // They move to test Layers as those modules become Effect services (docs/migration.md).
      files: [
        "apps/api/src/durable-objects/lint-runner.test.ts",
        "apps/api/src/durable-objects/machine-link.test.ts",
        "apps/api/src/durable-objects/pick-runner.test.ts",
        "apps/api/src/durable-objects/provider-takeover.test.ts",
        "apps/api/src/durable-objects/router.test.ts",
      ],
      rules: { "anti-slop/no-module-mocking": "off" },
    },
    {
      // The dashboard, the site and the packages they bundle don't depend on Effect. Pulling it in
      // for Match would grow the dashboard's first load past its budget (scripts/web-entry-size.mjs).
      files: ["apps/web/**", "apps/site/**", "packages/runner-order/**", "packages/providers/**"],
      rules: { "anti-slop-effect/prefer-effect-match": "off" },
    },
    {
      // Recharts names its custom-render prop and that prop's type `shape` (BarShapeProps).
      files: [
        "apps/web/src/components/duration-chart.tsx",
        "apps/web/src/components/stacked-bars.tsx",
        "apps/web/src/components/workflow-runs-chart.tsx",
      ],
      rules: { "anti-slop/no-shape-in-symbol-names": "off" },
    },
    {
      // A test double names the members it gives and leaves their types to the test, so its
      // values are unknown on purpose. stub() checks the names against the real type.
      files: ["apps/*/src/test-stub.ts", "apps/api/src/testing-durable-object.ts"],
      rules: { "anti-slop/no-unsafe-dictionary-type": "off" },
    },
    {
      // The JSON readers code without a schema library parses with (the dashboard and the site
      // keep zod out of their bundles): the one place that tells JSON's primitive types apart.
      files: ["packages/api-types/src/json.ts"],
      rules: { "anti-slop/no-runtime-typeof": "off" },
    },
    {
      // shadcn/ui's chart component as the shadcn CLI ships it, kept close to upstream so updates
      // apply. It reads Recharts' payloads, which Recharts types as any.
      files: ["apps/web/src/components/ui/chart.tsx"],
      rules: {
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/require-safety-comment-for-type-assertion": "off",
      },
    },
    {
      // Log through apps/api/src/log.ts, so every line has the same shape (docs/observability.md#logs).
      files: ["apps/api/**"],
      rules: { "no-console": "error" },
    },
    {
      files: ["apps/api/**/*.test.ts", "apps/api/scripts/**", "apps/api/container/**"],
      rules: { "no-console": "off" },
    },
    {
      // Last, so it wins over inheritedFiles: code that moved to Effect gets every rule back.
      files: effectFiles,
      rules: {
        ...recommended.rules,
        ...effectRules("error"),
        ...observabilityRules("error"),
      },
    },
  ],
});
