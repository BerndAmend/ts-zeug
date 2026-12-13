/**
 * Pack smoke test: installs the packed tarball into a temporary project and
 * exercises every public entry point — root import, `./helper`, `./msgpack`,
 * `./mqtt` subpaths, and the published type declarations.
 *
 * Run with `npm run test:pack`. `npm pack` triggers `prepack`, so the tarball
 * always matches the current sources. Pass `--tarball <path>` to smoke-test an
 * already-packed tarball without running `npm pack` again.
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */
import { spawnSync } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = dirname(import.meta.dirname);
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc6");

/** Runs a command and fails the script with its output on a non-zero exit. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    throw new Error(
      `${command} ${args.join(" ")} exited with ${result.status}`,
    );
  }
  return result.stdout ?? "";
}

function runNpm(args, options) {
  const npmCli = process.env.npm_execpath;
  return npmCli
    ? run(process.execPath, [npmCli, ...args], options)
    : run("npm", args, options);
}

function parseTarballArg(argv) {
  let tarball;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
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

const providedTarball = parseTarballArg(process.argv.slice(2));
const workspace = await mkdtemp(join(tmpdir(), "ts-zeug-pack-"));
try {
  let tarball = providedTarball;
  if (tarball) {
    await access(tarball);
  } else {
    const packOutput = runNpm(["pack", "--pack-destination", workspace], {
      cwd: repo,
    });
    const filename = packOutput.trim().split(/\r?\n/).at(-1)?.trim();
    if (!filename) {
      throw new Error("npm pack did not output a tarball filename");
    }
    tarball = join(workspace, filename);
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
  run(process.execPath, [tsc, "-p", join(workspace, "tsconfig.client.json")], {
    cwd: workspace,
  });

  console.log("pack smoke ok");
} finally {
  await rm(workspace, { recursive: true, force: true });
}
