import { defineConfig } from "vitest/config";
import workspaceConfig from "../../vitest.config.js";

export default defineConfig({
  ...workspaceConfig,
  test: {
    ...workspaceConfig.test,
    include: ["packages/patchworks/test/**/*.{test,spec}.ts"],
    coverage: {
      ...workspaceConfig.test?.coverage,
      include: ["packages/patchworks/src/**/*.ts"],
      reportsDirectory: "./coverage/patchworks",
    },
  },
});
