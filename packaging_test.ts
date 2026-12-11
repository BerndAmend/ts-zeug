/**
 * Packaging invariants that keep a browser bundle free of Node transports and
 * verify conditional subpath exports/imports.
 */
import { test } from "vitest";
import { readFileSync } from "node:fs";
import { assert, assertEquals } from "./test_util.ts";

type PackageJson = {
  sideEffects?: boolean;
  browser?: unknown;
  imports: Record<string, Record<string, string>>;
  exports: Record<string, Record<string, string> | string>;
};

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as PackageJson;

test("package.json declares sideEffects: false and uses conditional #socket imports", () => {
  assertEquals(pkg.sideEffects, false);
  assertEquals(pkg.browser, undefined);
  assertEquals(pkg.imports["#socket"], {
    types: "./dist/helper/socket.d.ts",
    browser: "./dist/helper/socket.browser.js",
    default: "./dist/helper/socket.js",
  });
});

test("root and subpath exports expose types and default entry points, without mqtt/server", () => {
  for (const subpath of [".", "./helper", "./msgpack", "./mqtt"]) {
    const entry = pkg.exports[subpath];
    assert(typeof entry === "object", `missing export ${subpath}`);
    assert(entry.types !== undefined, `${subpath} should expose types`);
    assert(entry.default !== undefined, `${subpath} should expose default`);
  }
  assertEquals(pkg.exports["./mqtt/server"], undefined);
});

test("the browser socket stub does not import Node builtins", () => {
  const source = readFileSync(
    new URL("./helper/socket.browser.ts", import.meta.url),
    "utf8",
  );
  // Covers side-effect imports and require(), not just `from "node:"`.
  assert(!/["']node:/.test(source));
});
