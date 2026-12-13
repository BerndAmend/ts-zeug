/**
 * Browser bundle gate.
 *
 * Bundles the built entry points (`dist/mod.js`, `dist/helper/mod.js`,
 * `dist/msgpack/mod.js`, `dist/mqtt/mod.js`) via Vite/Rollup using the
 * package's `browser` condition (relying solely on `package.json`
 * `imports`/`exports` conditions, without manual aliases), and inspects the
 * external hook and output chunk imports to fail if any `node:` or bare Node
 * builtin is reachable. Run after `npm run build`.
 *
 * `--self-test` additionally runs the exact same Vite/Rollup gate against
 * `scripts/node-import.fixture.js` (which imports `node:net`) and verifies
 * that the bundle gate rejects it.
 */
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const nodeBuiltins = new Set(
  builtinModules.flatMap((mod) =>
    mod.startsWith("node:") ? [mod, mod.slice(5)] : [mod, `node:${mod}`]
  ),
);

function isNodeBuiltin(id) {
  return id.startsWith("node:") || nodeBuiltins.has(id);
}

/**
 * Bundles `entry` for the browser and fails if Vite/Rollup encounters or emits
 * any Node builtin import (or Vite's browser-external stub).
 */
async function bundleAndVerifyBrowser(entry) {
  const seenBuiltins = new Set();
  const result = await build({
    root,
    configFile: false,
    logLevel: "error",
    resolve: {
      conditions: ["browser", "import", "default"],
    },
    build: {
      write: false,
      minify: false,
      lib: {
        entry,
        formats: ["es"],
      },
      rollupOptions: {
        external(id) {
          if (isNodeBuiltin(id)) {
            seenBuiltins.add(id);
            return true;
          }
          return false;
        },
      },
    },
  });

  const outputs = Array.isArray(result) ? result : [result];
  for (const bundle of outputs) {
    if (!("output" in bundle)) continue;
    for (const item of bundle.output) {
      if (item.type !== "chunk") continue;
      for (const imp of [...item.imports, ...item.dynamicImports]) {
        if (isNodeBuiltin(imp)) {
          throw new Error(
            `browser bundle chunk "${item.fileName}" imports Node builtin "${imp}"`,
          );
        }
      }
      if (
        item.modules &&
        Object.keys(item.modules).some((id) =>
          id.includes("__vite-browser-external")
        )
      ) {
        throw new Error(
          `browser bundle chunk "${item.fileName}" pulled in a Vite browser external stub`,
        );
      }
    }
  }

  if (seenBuiltins.size > 0) {
    throw new Error(
      `browser bundle depends on Node builtins: ${
        [...seenBuiltins].join(", ")
      }`,
    );
  }
}

await bundleAndVerifyBrowser({
  mod: path.join(root, "dist/mod.js"),
  helper: path.join(root, "dist/helper/mod.js"),
  msgpack: path.join(root, "dist/msgpack/mod.js"),
  mqtt: path.join(root, "dist/mqtt/mod.js"),
});
console.log("browser bundle ok");

if (process.argv.includes("--self-test")) {
  let caught;
  try {
    await bundleAndVerifyBrowser(
      path.join(root, "scripts/node-import.fixture.js"),
    );
  } catch (err) {
    caught = err;
  }
  if (!(caught instanceof Error) || !caught.message.includes("node:net")) {
    throw new Error(
      `browser build gate did not reject a node: import (got: ${
        String(caught)
      })`,
    );
  }
  console.log("browser bundle gate self-test ok");
}
