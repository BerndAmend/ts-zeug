/**
 * Helper to spawn and manage an external Mosquitto broker.
 * Used by the integration tests to run against a real MQTT implementation.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Locates the `mosquitto` broker binary.
 *
 * Checks, in order:
 *   1. the `MQTT_TEST_MOSQUITTO` environment variable (explicit override),
 *   2. `mosquitto` on the `PATH`,
 *   3. the Homebrew `sbin` directory (`mosquitto` is installed there on macOS),
 *   4. common system locations.
 *
 * @returns The path/command to use, or `undefined` when mosquitto is missing.
 */
export function findMosquitto(): string | undefined {
  const override = process.env.MQTT_TEST_MOSQUITTO;
  if (override) {
    if (override.includes("/") || override.includes("\\")) {
      return existsSync(override) ? override : undefined;
    }
    return spawnSync(override, ["-h"], { stdio: "ignore" }).error === undefined
      ? override
      : undefined;
  }

  if (spawnSync("mosquitto", ["-h"], { stdio: "ignore" }).error === undefined) {
    return "mosquitto";
  }

  const candidates: string[] = [];
  const brew = spawnSync("brew", ["--prefix", "mosquitto"], {
    encoding: "utf8",
  });
  if (brew.status === 0 && brew.stdout) {
    candidates.push(join(brew.stdout.trim(), "sbin", "mosquitto"));
  }
  candidates.push(
    "/opt/homebrew/sbin/mosquitto",
    "/usr/local/sbin/mosquitto",
    "/usr/sbin/mosquitto",
    "/usr/bin/mosquitto",
  );

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Manages a local `mosquitto` process started with a generated configuration.
 * The broker listens for plain MQTT on {@link port} and for MQTT over
 * WebSockets on `port + 1`, allowing clients, wildcards and retained messages
 * to be tested against a reference implementation.
 *
 * @example
 * ```ts
 * await using mosquitto = new Mosquitto();
 * mosquitto.start();
 * ```
 */
export class Mosquitto {
  /** Port for the plain MQTT listener. */
  port: number;
  /** Optional bind address for the listeners. */
  brokerBindAddress: string;

  #tempDir: string | undefined;
  #configFilename: string | undefined;
  #child: ChildProcess | undefined;
  #startError: Error | undefined;
  #exitPromise: Promise<void> | undefined;

  /**
   * Creates a new Mosquitto manager.
   * @param port - Port for the plain MQTT listener (default: 1883)
   * @param brokerBindAddress - Optional bind address for the listeners
   */
  constructor(port = 1883, brokerBindAddress = "") {
    this.port = port;
    this.brokerBindAddress = brokerBindAddress;
  }

  /** Stops the broker if it is running and removes its temporary directory. */
  async [Symbol.asyncDispose]() {
    await this.stop();
  }

  #writeMosquittoConfig(): string {
    if (this.#tempDir === undefined || !existsSync(this.#tempDir)) {
      this.#tempDir = mkdtempSync(join(tmpdir(), "ts-zeug-mosquitto-"));
      this.#configFilename = join(this.#tempDir, "mosquitto.conf");
    }
    const configFilename = this.#configFilename ??
      join(this.#tempDir, "mosquitto.conf");
    this.#configFilename = configFilename;
    const config = `persistent_client_expiration 1d
set_tcp_nodelay true
max_packet_size 16777216
allow_anonymous true
max_queued_messages 10000

listener ${this.port} ${this.brokerBindAddress}
protocol mqtt

listener ${this.port + 1} ${this.brokerBindAddress}
protocol websockets
`;
    writeFileSync(configFilename, config);
    return configFilename;
  }

  #startProcess(configFilename: string) {
    this.#startError = undefined;
    const child = spawn(
      findMosquitto() ?? "mosquitto",
      ["-c", configFilename],
      {
        stdio: ["pipe", "ignore", "inherit"],
      },
    );
    this.#child = child;
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.#exitPromise = promise;
    child.once("exit", () => {
      if (this.#child === child) this.#child = undefined;
      resolve(undefined);
    });
    // Without a listener Node treats a missing or non-executable binary as an
    // unhandled "error" event and terminates the whole process.
    child.once("error", (error) => {
      this.#startError = error;
      if (this.#child === child) this.#child = undefined;
      resolve(undefined);
    });
  }

  /** Writes the generated configuration and spawns the mosquitto process. */
  start() {
    if (this.#child) {
      throw new Error("mosquitto was already started");
    }

    const configFilename = this.#writeMosquittoConfig();
    this.#startProcess(configFilename);
  }

  /** Terminates the broker process, waits for it to exit, and cleans up temporary files. */
  async stop() {
    const child = this.#child;
    const exitPromise = this.#exitPromise;
    try {
      if (child) {
        try {
          child.stdin?.end();
        } catch {
          // The process may already have exited.
        }
        try {
          child.kill();
        } catch {
          // The process may already have exited.
        }
        if (exitPromise) {
          let killTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }, 2_000);
            await exitPromise;
          } finally {
            clearTimeout(killTimer);
          }
        }
      }
    } finally {
      this.#child = undefined;
      this.#exitPromise = undefined;
      this.#cleanupTempDir();
    }
    const startError = this.#startError;
    this.#startError = undefined;
    if (startError !== undefined) throw startError;
  }

  /** Removes the generated temporary configuration directory. */
  #cleanupTempDir() {
    if (this.#tempDir === undefined) return;
    const dir = this.#tempDir;
    this.#tempDir = undefined;
    this.#configFilename = undefined;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
