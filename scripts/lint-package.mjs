/**
 * Package lint gate: packs the package once into a temporary directory and
 * runs both `publint` and `@arethetypeswrong/cli` (`attw --profile esm-only`)
 * against the resulting tarball, avoiding redundant `npm pack` / `prepack`
 * builds.
 *
 * Pass `--tarball <path>` to lint an already-packed tarball instead of
 * running `npm pack`.
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = dirname(import.meta.dirname);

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

function resolveBin(pkgName, binName = pkgName) {
  const pkgJsonPath = join(repo, "node_modules", pkgName, "package.json");
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[binName];
  if (!rel) {
    throw new Error(`Could not resolve bin "${binName}" from ${pkgJsonPath}`);
  }
  return join(dirname(pkgJsonPath), rel);
}

function runNpm(args, options = {}) {
  const npmCli = process.env.npm_execpath;
  const command = npmCli ? process.execPath : "npm";
  const commandArgs = npmCli ? [npmCli, ...args] : args;
  const result = spawnSync(command, commandArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    throw new Error(`npm ${args.join(" ")} exited with ${result.status}`);
  }
  return result.stdout ?? "";
}

function runNodeAsync(scriptPath, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

const providedTarball = parseTarballArg(process.argv.slice(2));
const tempDir = providedTarball
  ? undefined
  : await mkdtemp(join(tmpdir(), "ts-zeug-lint-"));

try {
  let tarball = providedTarball;
  if (tarball) {
    await access(tarball);
  } else {
    const packOutput = runNpm(["pack", "--pack-destination", tempDir], {
      cwd: repo,
    });
    const filename = packOutput.trim().split(/\r?\n/).at(-1)?.trim();
    if (!filename) {
      throw new Error("npm pack did not output a tarball filename");
    }
    tarball = join(tempDir, filename);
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
    throw new Error(
      `publint exited with ${publintResult.code ?? publintResult.signal}`,
    );
  }
  if (attwResult.code !== 0) {
    throw new Error(`attw exited with ${attwResult.code ?? attwResult.signal}`);
  }
} finally {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
}
