// @ts-check
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import eslintConfigPrettier from "eslint-config-prettier/flat";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  {
    ignores: ["dist/**", "coverage/**", "*.tgz"],
  },
  js.configs.recommended,
  {
    // Config files (e.g. eslint.config.js) are plain ESM and run in Node.js.
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ["**/*.ts"],
    extends: [
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      // The library runs in the browser as well as in Node.js, so both sets of
      // globals are available.
      globals: {
        ...globals.node,
        ...globals.browser,
      },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Bindings that are intentionally unused are prefixed with an underscore.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      // Interpolating numbers is safe and pervasive when dealing with wire
      // protocol sizes, ports and the like.
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        { allowNumber: true },
      ],
      // `while (true)` is preferred over `for (;;)` for clearly intentional
      // infinite loops.
      "@typescript-eslint/no-unnecessary-condition": [
        "error",
        { allowConstantLoopConditions: "only-allowed-literals" },
      ],
      // Data-shape types are declared as `type` aliases on purpose, so they are
      // not extensible via declaration merging.
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
    },
  },
  // Must come last: turns off rules that conflict with Prettier.
  eslintConfigPrettier,
);
