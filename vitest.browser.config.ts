import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";

const browserSocketStub = fileURLToPath(
  new URL("./helper/socket.browser.ts", import.meta.url),
);

export default defineConfig({
  plugins: [
    {
      name: "browser-socket-stub",
      enforce: "pre",
      resolveId(source, _importer, options) {
        // Route browser-side source imports to the browser stub (matching
        // `#socket` in package.json) while leaving Node-side `globalSetup`
        // (`options.ssr === true`) on the real `helper/socket.ts`.
        if (!options.ssr && source.endsWith("/helper/socket.ts")) {
          return browserSocketStub;
        }
        return undefined;
      },
    },
  ],
  test: {
    // Browser suites only. Node suites use vitest.config.ts.
    include: ["**/*.browser_test.ts"],
    exclude: ["**/node_modules/**", "dist/**", "examples/**"],
    setupFiles: [],
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: "chromium" }],
    },
    // Starting Mosquitto is a Node-side concern.
    globalSetup: ["./browser_test_setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
