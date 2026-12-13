/**
 * Starts a local Mosquitto broker for the browser suite on an ephemeral
 * WebSocket listener (`ws://127.0.0.1:<port>`). Runs in Node, not in the
 * browser.
 */
import net from "node:net";
import type { TestProject } from "vitest/node";
import "./browser_test_config.ts";
import { findMosquitto, Mosquitto } from "./mqtt/Mosquitto.ts";

let broker: Mosquitto | undefined;

function getFreePortPair(attemptsRemaining = 20): Promise<number> {
  if (attemptsRemaining <= 0) {
    return Promise.reject(
      new Error("Could not find a free consecutive port pair"),
    );
  }
  return new Promise((resolve, reject) => {
    const srv1 = net.createServer();
    srv1.once("error", reject);
    srv1.listen(0, "127.0.0.1", () => {
      const addr = srv1.address();
      if (!addr || typeof addr === "string") {
        srv1.close();
        reject(new Error("Could not determine free port"));
        return;
      }
      const port = addr.port;
      if (port >= 65535) {
        srv1.close(() => {
          resolve(getFreePortPair(attemptsRemaining - 1));
        });
        return;
      }
      const srv2 = net.createServer();
      srv2.once("error", () => {
        srv1.close(() => {
          resolve(getFreePortPair(attemptsRemaining - 1));
        });
      });
      srv2.listen(port + 1, "127.0.0.1", () => {
        srv2.close(() => {
          srv1.close(() => {
            resolve(port);
          });
        });
      });
    });
  });
}

async function waitForPort(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Mosquitto did not open port ${port} within ${timeoutMs}ms`);
}

export async function setup(project: TestProject): Promise<void> {
  if (!findMosquitto()) {
    throw new Error(
      "mosquitto binary not found; install mosquitto or set MQTT_TEST_MOSQUITTO",
    );
  }
  const port = await getFreePortPair();
  const mosquitto = new Mosquitto(port, "127.0.0.1");
  mosquitto.start();
  try {
    await waitForPort(port + 1);
  } catch (err) {
    await mosquitto[Symbol.asyncDispose]();
    throw err;
  }
  broker = mosquitto;
  project.provide("browserBrokerUrl", `ws://127.0.0.1:${port + 1}`);
}

export async function teardown(): Promise<void> {
  await broker?.[Symbol.asyncDispose]();
  broker = undefined;
}
