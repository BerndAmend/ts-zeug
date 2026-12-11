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
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc6");
const distDir = path.join(root, "dist");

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

/** Recursively yields all file paths under `dir`. */
function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

for (const file of walk(distDir)) {
  if (!file.endsWith(".d.ts")) continue;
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
