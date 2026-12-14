/**
 * Project build, browser-bundle, package-lint, and pack-smoke tasks.
 *
 * Executed directly by Node.js >= 26 without a build step:
 *   node scripts/tasks.ts build
 *   node scripts/tasks.ts browser [--self-test]
 *   node scripts/tasks.ts lint-package [--tarball <path>]
 *   node scripts/tasks.ts pack-smoke [--tarball <path>]
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */
import {
  spawn,
  spawnSync,
  type SpawnOptions,
  type SpawnSyncOptions,
} from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build as viteBuild } from "vite";

const repo = dirname(import.meta.dirname);

type PackageJsonBin = {
  bin?: string | Record<string, string>;
};

type AsyncCommandResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

type BrowserEntry = string | Record<string, string>;

function resolveBin(pkgName: string, binName: string = pkgName): string {
  const pkgJsonPath = join(repo, "node_modules", pkgName, "package.json");
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as PackageJsonBin;
  const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[binName];
  if (!rel) {
    throw new Error(`Could not resolve bin "${binName}" from ${pkgJsonPath}`);
  }
  return join(dirname(pkgJsonPath), rel);
}

function run(
  command: string,
  args: readonly string[],
  options: Omit<SpawnSyncOptions, "encoding" | "stdio"> = {},
): string {
  const result = spawnSync(command, args, {
    ...options,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.stderr.write(result.stdout);
    process.stderr.write(result.stderr);
    const exit = result.status ?? result.signal ?? "unknown";
    throw new Error(`${command} ${args.join(" ")} exited with ${exit}`);
  }
  return result.stdout;
}

function runNpm(
  args: readonly string[],
  options: Omit<SpawnSyncOptions, "encoding" | "stdio"> = {},
): string {
  const npmCli = process.env.npm_execpath;
  return npmCli
    ? run(process.execPath, [npmCli, ...args], options)
    : run("npm", args, options);
}

function runNodeAsync(
  scriptPath: string,
  args: readonly string[],
  options: Omit<SpawnOptions, "stdio"> = {},
): Promise<AsyncCommandResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

function parseTarballArg(argv: readonly string[]): string | undefined {
  let tarball: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--tarball") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing path after --tarball");
      }
      tarball = resolve(next);
    } else if (arg.startsWith("--tarball=")) {
      const value = arg.slice("--tarball=".length);
      if (!value) {
        throw new Error("Missing path after --tarball=");
      }
      tarball = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return tarball;
}

function packTarball(destination: string): string {
  const packOutput = runNpm(["pack", "--pack-destination", destination], {
    cwd: repo,
  });
  const filename = packOutput.trim().split(/\r?\n/).at(-1)?.trim();
  if (!filename) {
    throw new Error("npm pack did not output a tarball filename");
  }
  return join(destination, filename);
}

/**
 * Production build:
 * 1. Compiles TypeScript sources via TypeScript 7 (`tsc -p tsconfig.build.json`)
 *    into `dist/`.
 * 2. Rewrites relative `.ts` specifiers in emitted `.d.ts` files to `.js`
 *    (`rewriteRelativeImportExtensions` rewrites `.js` output files, while
 *    declaration files preserve source `.ts` specifiers).
 * 3. Rewrites `import("../helper/socket.js")` in `dist/mqtt/Client.js` to
 *    `import("#socket")` so browser bundlers resolve
 *    `dist/helper/socket.browser.js` via `package.json#imports` while direct
 *    TypeScript execution (`deno`, `bun`, Vitest) keeps relative `.ts` imports.
 */
function runBuild(args: readonly string[]): void {
  if (args.length > 0) {
    throw new Error(`Unknown argument: ${args[0] ?? ""}`);
  }

  const tsc = resolveBin("typescript7", "tsc");
  const distDir = join(repo, "dist");

  rmSync(distDir, { recursive: true, force: true });

  const compile = spawnSync(
    process.execPath,
    [tsc, "-p", join(repo, "tsconfig.build.json")],
    {
      cwd: repo,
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
    const file = join(entry.parentPath, entry.name);
    const original = readFileSync(file, "utf8");
    const updated = original
      .replace(/(from\s+["']\.\.?\/[^"']+?)\.ts(["'])/g, "$1.js$2")
      .replace(/(import\(\s*["']\.\.?\/[^"']+?)\.ts(["']\s*\))/g, "$1.js$2");
    if (updated !== original) {
      writeFileSync(file, updated, "utf8");
    }
  }

  const clientJsPath = join(distDir, "mqtt", "Client.js");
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
}

const nodeBuiltins = new Set(
  builtinModules.flatMap((mod) =>
    mod.startsWith("node:") ? [mod, mod.slice(5)] : [mod, `node:${mod}`],
  ),
);

function isNodeBuiltin(id: string): boolean {
  return id.startsWith("node:") || nodeBuiltins.has(id);
}

/**
 * Bundles `entry` for the browser and fails if Vite/Rolldown encounters or
 * emits any Node builtin import (or Vite's browser-external stub).
 */
async function bundleAndVerifyBrowser(entry: BrowserEntry): Promise<void> {
  const seenBuiltins = new Set<string>();
  const result = await viteBuild({
    root: repo,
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
      rolldownOptions: {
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
        Object.keys(item.modules).some((id) =>
          id.includes("__vite-browser-external"),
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
      `browser bundle depends on Node builtins: ${[...seenBuiltins].join(
        ", ",
      )}`,
    );
  }
}

/**
 * Browser bundle gate: bundles all built entry points using the `browser`
 * condition and fails if any Node builtin is reachable. With `--self-test`,
 * additionally verifies that a temporary fixture importing `node:net` is
 * rejected.
 */
async function runBrowser(args: readonly string[]): Promise<void> {
  let selfTest = false;
  for (const arg of args) {
    if (arg === "--self-test") {
      selfTest = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  await bundleAndVerifyBrowser({
    mod: join(repo, "dist/mod.js"),
    helper: join(repo, "dist/helper/mod.js"),
    msgpack: join(repo, "dist/msgpack/mod.js"),
    mqtt: join(repo, "dist/mqtt/mod.js"),
  });
  console.log("browser bundle ok");

  if (selfTest) {
    const tempDir = await mkdtemp(join(tmpdir(), "ts-zeug-browser-selftest-"));
    try {
      const fixturePath = join(tempDir, "node-import.fixture.js");
      await writeFile(fixturePath, 'import "node:net";\nexport default 1;\n');
      let caught: unknown;
      try {
        await bundleAndVerifyBrowser(fixturePath);
      } catch (err: unknown) {
        caught = err;
      }
      if (!(caught instanceof Error) || !caught.message.includes("node:net")) {
        throw new Error(
          `browser build gate did not reject a node: import (got: ${String(
            caught,
          )})`,
        );
      }
      console.log("browser bundle gate self-test ok");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

/**
 * Package lint gate: packs the package once into a temporary directory (or uses
 * `--tarball <path>`) and runs both `publint` and `attw --profile esm-only`.
 */
async function runLintPackage(args: readonly string[]): Promise<void> {
  const providedTarball = parseTarballArg(args);
  const tempDir = providedTarball
    ? undefined
    : await mkdtemp(join(tmpdir(), "ts-zeug-lint-"));

  try {
    let tarball: string;
    if (providedTarball) {
      await access(providedTarball);
      tarball = providedTarball;
    } else {
      if (!tempDir) {
        throw new Error("Expected temporary directory for npm pack");
      }
      tarball = packTarball(tempDir);
    }

    const publintBin = resolveBin("publint");
    const attwBin = resolveBin("@arethetypeswrong/cli", "attw");

    const [publintResult, attwResult] = await Promise.all([
      runNodeAsync(publintBin, [tarball], { cwd: repo }),
      runNodeAsync(attwBin, [tarball, "--profile", "esm-only"], { cwd: repo }),
    ]);

    process.stdout.write(publintResult.stdout);
    process.stderr.write(publintResult.stderr);
    process.stdout.write(attwResult.stdout);
    process.stderr.write(attwResult.stderr);

    if (publintResult.code !== 0) {
      const exit = publintResult.code ?? publintResult.signal ?? "unknown";
      throw new Error(`publint exited with ${exit}`);
    }
    if (attwResult.code !== 0) {
      const exit = attwResult.code ?? attwResult.signal ?? "unknown";
      throw new Error(`attw exited with ${exit}`);
    }
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

/**
 * Pack smoke test: installs the packed tarball into a temporary project and
 * exercises every public entry point (runtime imports and published `.d.ts`
 * declarations under TypeScript 7 without `@types/node`).
 */
async function runPackSmoke(args: readonly string[]): Promise<void> {
  const providedTarball = parseTarballArg(args);
  const tsc = resolveBin("typescript7", "tsc");
  const workspace = await mkdtemp(join(tmpdir(), "ts-zeug-pack-"));

  try {
    let tarball: string;
    if (providedTarball) {
      await access(providedTarball);
      tarball = providedTarball;
    } else {
      tarball = packTarball(workspace);
    }

    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({
        name: "pack-smoke",
        private: true,
        type: "module",
      }),
    );
    runNpm(
      [
        "install",
        "--offline",
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
        tarball,
      ],
      { cwd: workspace },
    );

    // Root and subpath entry points all load and expose their public symbols.
    await writeFile(
      join(workspace, "root.mjs"),
      `import { helper, mqtt, msgpack } from "ts-zeug";
import * as helperSub from "ts-zeug/helper";
import * as msgpackSub from "ts-zeug/msgpack";
import * as mqttSub from "ts-zeug/mqtt";

if (typeof helper.DataReader !== "function") throw new Error("helper export");
if (helperSub.DataReader !== helper.DataReader) throw new Error("helper subpath");
if (typeof mqtt.Client !== "function") throw new Error("mqtt export");
if (mqttSub.Client !== mqtt.Client) throw new Error("mqtt subpath");
if (typeof msgpack.serialize !== "function") throw new Error("msgpack export");
if (msgpackSub.serialize !== msgpack.serialize) throw new Error("msgpack subpath");

const encoded = msgpack.serialize({ ok: true, count: 42 });
const decoded = msgpack.deserialize(encoded);
if (decoded.ok !== true || decoded.count !== 42) {
  throw new Error("msgpack roundtrip failed");
}
console.log("exports and roundtrip ok");
`,
    );
    run(process.execPath, [join(workspace, "root.mjs")], { cwd: workspace });

    // Published declarations type-check cleanly without @types/node installed.
    await writeFile(
      join(workspace, "check-client.ts"),
      `import { helper, mqtt, msgpack } from "ts-zeug";
import { DataReader } from "ts-zeug/helper";
import { serialize } from "ts-zeug/msgpack";
import { Client, ControlPacketType, QoS } from "ts-zeug/mqtt";

const client: Client = new mqtt.Client("ws://localhost:8080");
const reader: DataReader = new helper.DataReader(new Uint8Array([1, 2]));
const serialized: Uint8Array = serialize({ ok: true });
const roundTrip: unknown = msgpack.deserialize(serialized);
const qos: QoS = QoS.At_most_once_delivery;
const pktType: ControlPacketType = ControlPacketType.Publish;
void client;
void reader;
void roundTrip;
void qos;
void pktType;
`,
    );
    await writeFile(
      join(workspace, "tsconfig.client.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ESNext",
            module: "nodenext",
            moduleResolution: "nodenext",
            lib: ["ESNext", "DOM", "DOM.Iterable", "DOM.AsyncIterable"],
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            types: [],
          },
          include: ["check-client.ts"],
        },
        null,
        2,
      ),
    );
    run(
      process.execPath,
      [tsc, "-p", join(workspace, "tsconfig.client.json")],
      {
        cwd: workspace,
      },
    );

    console.log("pack smoke ok");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case "build":
      runBuild(args);
      return;
    case "browser":
      await runBrowser(args);
      return;
    case "lint-package":
      await runLintPackage(args);
      return;
    case "pack-smoke":
      await runPackSmoke(args);
      return;
    default:
      throw new Error(
        `Usage: node scripts/tasks.ts <build|browser|lint-package|pack-smoke> [options] (got: ${
          command ?? "<none>"
        })`,
      );
  }
}

await main(process.argv.slice(2));
