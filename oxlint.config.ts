import { defineConfig } from "oxlint";

export default defineConfig({
  plugins: ["typescript", "react", "jsx-a11y", "import", "vitest"],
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
    "eslint/no-shadow": "error",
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
    "typescript/consistent-type-definitions": ["error", "type"],
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": "error",
    "typescript/no-unnecessary-type-assertion": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",
    "typescript/no-unsafe-type-assertion": "error",
    "typescript/no-unnecessary-type-conversion": "error",
  },
  overrides: [
    {
      files: ["docs/**/*.{ts,tsx}"],
      rules: { "react/react-in-jsx-scope": "off" },
    },
    {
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
