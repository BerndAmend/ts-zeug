/**
 * Production build script.
 *
 * 1. Compiles TypeScript sources via `tsc6 -p tsconfig.build.json` into `dist/`.
 * 2. Rewrites relative `.ts` specifiers in emitted `.d.ts` files to `.js`
 *    (TypeScript's `rewriteRelativeImportExtensions` rewrites `.js` output
 *    files, while declaration files preserve source `.ts` specifiers unless
 *    normalized).
 * 3. Rewrites `import("../helper/socket.js")` in `dist/mqtt/Client.js`
 *    to the conditional subpath import `import("#socket")` so browser bundlers
 *    resolve `dist/helper/socket.browser.js` via `package.json#imports` while
 *    direct TypeScript execution (`deno`, `bun`, Vitest) keeps relative `.ts`
 *    imports.
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc6");
const distDir = path.join(root, "dist");

rmSync(distDir, { recursive: true, force: true });

const compile = spawnSync(
  process.execPath,
  [tsc, "-p", path.join(root, "tsconfig.build.json")],
  {
    cwd: root,
    stdio: "inherit",
  },
);
if (compile.error) {
  throw compile.error;
}
if (compile.status !== 0) {
  process.exit(compile.status ?? 1);
}

for (const entry of readdirSync(distDir, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile() || !entry.name.endsWith(".d.ts")) continue;
  const file = path.join(entry.parentPath, entry.name);
  const original = readFileSync(file, "utf8");
  const updated = original
    .replace(/(from\s+["']\.\.?\/[^"']+?)\.ts(["'])/g, "$1.js$2")
    .replace(/(import\(\s*["']\.\.?\/[^"']+?)\.ts(["']\s*\))/g, "$1.js$2");
  if (updated !== original) {
    writeFileSync(file, updated, "utf8");
  }
}

const clientJsPath = path.join(distDir, "mqtt", "Client.js");
const clientJs = readFileSync(clientJsPath, "utf8");
let replacements = 0;
const updatedClientJs = clientJs.replace(
  /import\(\s*["']\.\.\/helper\/socket\.js["']\s*\)/g,
  () => {
    replacements++;
    return 'import("#socket")';
  },
);
if (replacements === 0) {
  throw new Error("Expected socket dynamic imports in dist/mqtt/Client.js");
}
writeFileSync(clientJsPath, updatedClientJs, "utf8");
