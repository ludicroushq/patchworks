import { defineConfig } from "oxlint";

export default defineConfig({
  plugins: ["node", "oxc", "typescript", "react", "jsx-a11y", "import", "vitest"],
  categories: {
    correctness: "error",
    suspicious: "error",
    perf: "error",
  },
  ignorePatterns: [
    "**/.next/**",
    "**/.source/**",
    "**/dist/**",
    "coverage/**",
    "node_modules/**",
    "docs/next-env.d.ts",
  ],
  options: {
    denyWarnings: true,
    reportUnusedDisableDirectives: "error",
    respectEslintDisableDirectives: false,
    typeAware: true,
  },
  rules: {
    "eslint/array-callback-return": "error",
    "eslint/curly": ["error", "multi-line"],
    "eslint/no-duplicate-imports": ["error", { allowSeparateTypeImports: true }],
    "eslint/no-nested-ternary": "error",
    "eslint/no-shadow": "error",
    "eslint/no-throw-literal": "error",
    // Cover node:process imports as well as uses of the global process object.
    "eslint/no-restricted-properties": [
      "error",
      {
        object: "process",
        property: "env",
        message: "Read process.env at a process boundary and pass the required values in.",
      },
    ],
    "eslint/no-warning-comments": [
      "error",
      {
        terms: [
          "eslint-disable",
          "oxlint-disable",
          "@ts-ignore",
          "@ts-nocheck",
          "@ts-expect-error",
        ],
        location: "anywhere",
      },
    ],
    "import/consistent-type-specifier-style": ["error", "prefer-top-level"],
    "import/no-cycle": "error",
    "node/no-process-env": "error",
    "typescript/consistent-return": "error",
    "typescript/consistent-type-definitions": ["error", "type"],
    "typescript/no-confusing-void-expression": "error",
    "typescript/no-deprecated": "error",
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": "error",
    "typescript/no-redundant-type-constituents": "error",
    "typescript/no-unnecessary-boolean-literal-compare": "error",
    "typescript/no-unnecessary-type-assertion": "error",
    "typescript/no-unnecessary-type-conversion": "error",
    "typescript/no-unnecessary-type-parameters": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",
    "typescript/no-unsafe-type-assertion": "error",
    "typescript/return-await": ["error", "in-try-catch"],
    "typescript/strict-void-return": "error",
    "typescript/switch-exhaustiveness-check": "error",
  },
  overrides: [
    {
      // CLI and Action boundaries read inputs or prepare child-process environments.
      files: [
        "action/entrypoint.mjs",
        "action/publisher.mjs",
        "action/runtime.mjs",
        "packages/patchworks/src/commands/create.ts",
        "packages/patchworks/src/commands/update.ts",
        "packages/patchworks/src/core/git.ts",
      ],
      rules: { "node/no-process-env": "off", "eslint/no-restricted-properties": "off" },
    },
    {
      files: ["packages/patchworks/src/commands/*.ts"],
      rules: { "typescript/no-unnecessary-condition": "error" },
    },
    {
      // Fixtures construct or restore the environments used by spawned processes.
      files: [
        "action/runtime.test.ts",
        "packages/patchworks/test/commands/create.test.ts",
        "packages/patchworks/test/update/helpers.ts",
        "tooling/composite/git-transport.cjs",
        "tooling/composite/runner.ts",
        "tooling/package-artifacts.ts",
      ],
      rules: { "node/no-process-env": "off", "eslint/no-restricted-properties": "off" },
    },
    {
      files: ["**/*.test.{ts,tsx,mjs}"],
      rules: {
        "vitest/no-duplicate-hooks": "error",
        "vitest/no-identical-title": "error",
        "vitest/prefer-called-once": "error",
        "vitest/prefer-import-in-mock": "error",
      },
    },
    {
      // Next uses the automatic JSX runtime.
      files: ["docs/**/*.{ts,tsx}"],
      rules: {
        "react/button-has-type": "error",
        "react/react-in-jsx-scope": "off",
        "react/rules-of-hooks": "error",
      },
    },
    {
      // The root layout imports the Tailwind CSS entry point for its side effects.
      files: ["docs/src/app/layout.tsx"],
      rules: { "import/no-unassigned-import": ["error", { allow: ["**/*.css"] }] },
    },
    {
      // Each page determines whether to make another GitHub request.
      files: ["action/runtime.mjs"],
      rules: { "eslint/no-await-in-loop": "off" },
    },
    {
      // Check ancestors in order and don't run parallel writes to Git's index or refs.
      files: [
        "packages/patchworks/src/create/control-files.ts",
        "packages/patchworks/src/update/ownership.ts",
        "packages/patchworks/src/update/patch.ts",
        "packages/patchworks/src/update/recovery.ts",
      ],
      rules: { "eslint/no-await-in-loop": "off" },
    },
    {
      // Composite steps consume earlier outputs. Verify scenarios and packages in order.
      files: [
        "tooling/composite/index.ts",
        "tooling/composite/runner.ts",
        "tooling/package-artifacts.ts",
      ],
      rules: { "eslint/no-await-in-loop": "off" },
    },
    {
      // Publication reports redacted diagnostics. Error causes can contain credentials.
      files: ["action/publisher.mjs"],
      rules: { "eslint/preserve-caught-error": "off" },
    },
  ],
});
