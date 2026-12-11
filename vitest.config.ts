import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // The project uses the `*_test.ts` naming convention.
    include: [
      "mqtt/**/*_test.ts",
      "msgpack/**/*_test.ts",
      "helper/**/*_test.ts",
      "*_test.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "dist/**",
      "examples/**",
      "**/*.browser_test.ts",
    ],
    // The broker integration tests start real servers and spawn runtimes.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
