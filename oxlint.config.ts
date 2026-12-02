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
    // Git operations and fixture runs must run in order.
    "eslint/no-await-in-loop": "off",
    "eslint/no-shadow": "error",
    "eslint/no-warning-comments": [
      "error",
      {
        terms: ["eslint-disable", "oxlint-disable", "@ts-ignore", "@ts-nocheck"],
        location: "anywhere",
      },
    ],
    "import/consistent-type-specifier-style": ["error", "prefer-top-level"],
    "import/no-cycle": "error",
    "typescript/consistent-type-definitions": ["error", "type"],
    "typescript/no-floating-promises": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",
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
      files: ["**/*.test.ts"],
      rules: {
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/no-unnecessary-type-assertion": "off",
      },
    },
    {
      // Publication reports redacted diagnostics. Error causes can contain credentials.
      files: ["action/publisher.mjs"],
      rules: { "eslint/preserve-caught-error": "off" },
    },
  ],
});
