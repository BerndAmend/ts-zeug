/**
 * MQTT 5.0 Client QoS 0 integration tests against a local Mosquitto broker.
 *
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import net from "node:net";
import { afterAll, beforeAll, describe, test } from "vitest";
import { deadline } from "../helper/mod.ts";
import { assert, assertEquals } from "../test_util.ts";
import {
  asClientID,
  asTopic,
  asTopicFilter,
  Client,
  ControlPacketType,
  PublishDeserializeOptions,
  QoS,
} from "./mod.ts";
import { findMosquitto, Mosquitto } from "./Mosquitto.ts";
import type { CustomPackets, CustomPacketType } from "./ClientSource.ts";
import type { AllPacket, Milliseconds, Seconds } from "./packets.ts";

function getFreePortPair(): Promise<number> {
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
      const srv2 = net.createServer();
      srv2.once("error", () => {
        srv1.close(() => {
          resolve(getFreePortPair());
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
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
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

async function nextPacketOfType<T extends ControlPacketType>(
  reader: ReadableStreamDefaultReader<AllPacket | CustomPackets>,
  type: T,
  timeoutMs = 5_000,
): Promise<Extract<AllPacket, { type: T }>> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const remaining = Math.max(10, end - Date.now());
    const { done, value } = await deadline(reader.read(), remaining);
    assert(!done, `stream closed before packet ${type}`);
    if (value.type === (type as ControlPacketType | CustomPacketType)) {
      return value as unknown as Extract<AllPacket, { type: T }>;
    }
  }
  throw new Error(`Timed out waiting for packet type ${type}`);
}

const hasMosquitto = findMosquitto() !== undefined;

describe.skipIf(!hasMosquitto)("MQTT Client (QoS 0 against Mosquitto)", () => {
  let mosquitto: Mosquitto;
  let tcpUrl = "";
  let wsUrl = "";

  beforeAll(async () => {
    const port = await getFreePortPair();
    mosquitto = new Mosquitto(port, "127.0.0.1");
    mosquitto.start();
    await waitForPort(port);
    await waitForPort(port + 1);
    tcpUrl = `mqtt://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port + 1}`;
  });

  afterAll(async () => {
    await mosquitto[Symbol.asyncDispose]();
  });

  for (const transport of ["tcp", "ws"] as const) {
    test(`QoS 0 publish/subscribe round-trip over ${transport}`, async () => {
      const url = transport === "tcp" ? tcpUrl : wsUrl;
      const client = new Client(
        url,
        {
          client_id: asClientID(`test-${transport}-${crypto.randomUUID()}`),
          keepalive: 0 as Seconds,
        },
        { reconnectTime: 100 as Milliseconds },
      );
      const reader = client.readable.getReader();
      try {
        await nextPacketOfType(reader, ControlPacketType.ConnAck);

        const topic = `qos0/${transport}/${crypto.randomUUID()}`;
        await client.subscribe({
          subscriptions: [
            {
              topic: asTopicFilter(topic),
              qos: QoS.At_most_once_delivery,
            },
          ],
        });

        await client.publish({
          topic: asTopic(topic),
          payload: "hello mqtt qos 0",
          qos: QoS.At_most_once_delivery,
        });

        const pub = await nextPacketOfType(reader, ControlPacketType.Publish);
        assertEquals(pub.topic, topic);
        assertEquals(pub.payload, "hello mqtt qos 0");
      } finally {
        reader.releaseLock();
        await client.close();
      }
    });
  }

  test("QoS 0 binary payload, wildcard subscription, and unsubscribe", async () => {
    const client = new Client(
      tcpUrl,
      {
        client_id: asClientID(`bin-${crypto.randomUUID()}`),
        keepalive: 0 as Seconds,
      },
      {
        reconnectTime: 100 as Milliseconds,
        publishDeserializeOptions: PublishDeserializeOptions.Uint8Array,
      },
    );
    const reader = client.readable.getReader();
    try {
      await nextPacketOfType(reader, ControlPacketType.ConnAck);

      const prefix = `bin/${crypto.randomUUID()}`;
      await client.subscribe({
        subscriptions: [
          {
            topic: asTopicFilter(`${prefix}/#`),
            qos: QoS.At_most_once_delivery,
          },
        ],
      });

      const payload = new Uint8Array([0, 1, 2, 127, 128, 255]);
      await client.publish({
        topic: asTopic(`${prefix}/a/b`),
        payload,
        qos: QoS.At_most_once_delivery,
      });

      const pub = await nextPacketOfType(reader, ControlPacketType.Publish);
      assertEquals(pub.topic, `${prefix}/a/b`);
      assertEquals(pub.payload, payload);

      await client.unsubscribe({
        topic_filters: [asTopicFilter(`${prefix}/#`)],
      });
    } finally {
      reader.releaseLock();
      await client.close();
    }
  });

  test("QoS 0 retained message is delivered to new subscriber", async () => {
    const topic = `retain/${crypto.randomUUID()}`;
    const pubClient = new Client(
      tcpUrl,
      {
        client_id: asClientID(`ret-pub-${crypto.randomUUID()}`),
        keepalive: 0 as Seconds,
      },
      { reconnectTime: 100 as Milliseconds },
    );
    const pubReader = pubClient.readable.getReader();
    try {
      await nextPacketOfType(pubReader, ControlPacketType.ConnAck);
      await pubClient.publish({
        topic: asTopic(topic),
        payload: "retained-value",
        retain: true,
        qos: QoS.At_most_once_delivery,
      });
      // Give broker a moment to persist retained message before closing.
      await pubClient.subscribe({
        subscriptions: [{ topic: asTopicFilter(topic) }],
      });
      const echo = await nextPacketOfType(pubReader, ControlPacketType.Publish);
      assertEquals(echo.payload, "retained-value");
    } finally {
      pubReader.releaseLock();
      await pubClient.close();
    }

    const subClient = new Client(
      tcpUrl,
      {
        client_id: asClientID(`ret-sub-${crypto.randomUUID()}`),
        keepalive: 0 as Seconds,
      },
      { reconnectTime: 100 as Milliseconds },
    );
    const subReader = subClient.readable.getReader();
    try {
      await nextPacketOfType(subReader, ControlPacketType.ConnAck);
      await subClient.subscribe({
        subscriptions: [{ topic: asTopicFilter(topic) }],
      });
      const pub = await nextPacketOfType(subReader, ControlPacketType.Publish);
      assertEquals(pub.topic, topic);
      assertEquals(pub.payload, "retained-value");
      assertEquals(pub.retain, true);
    } finally {
      subReader.releaseLock();
      await subClient.close();
    }
  });

  for (const transport of ["tcp", "ws"] as const) {
    test(`cleanly closes with active keepalive ping timer over ${transport}`, async () => {
      const countResources = (kind: string) =>
        process.getActiveResourcesInfo().filter((r) => r === kind).length;
      const url = transport === "tcp" ? tcpUrl : wsUrl;
      const baselineTimeouts = countResources("Timeout");
      const baselineSockets = countResources("TCPSocketWrap");

      const client = new Client(
        url,
        {
          client_id: asClientID(
            `keepalive-${transport}-${crypto.randomUUID()}`,
          ),
          keepalive: 1 as Seconds,
        },
        { reconnectTime: 100 as Milliseconds },
      );
      const stream = client.readable;
      const reader = stream.getReader();
      try {
        await nextPacketOfType(reader, ControlPacketType.ConnAck);
        // Wait past one keepalive interval so at least one PINGREQ/PINGRESP cycle runs.
        await new Promise((r) => setTimeout(r, 1_100));
        assert(client.isConnected);
      } finally {
        await deadline(client.close(), 2_000);
        // Drain CloseLocally and verify stream closes cleanly.
        while (!(await deadline(reader.read(), 1_000)).done) {
          // drain
        }
        reader.releaseLock();
      }
      assert(!client.isConnected);
      // Let microtask/close teardown of the underlying socket complete.
      await new Promise((r) => setTimeout(r, 50));
      assert(
        countResources("Timeout") <= baselineTimeouts,
        `expected no leaked Timeout handles after closing ${transport} client`,
      );
      assert(
        countResources("TCPSocketWrap") <= baselineSockets,
        `expected no leaked TCPSocketWrap handles after closing ${transport} client`,
      );
    });

    test(`await using cleanly disposes active keepalive ping timer over ${transport} after breaking out of for-await`, async () => {
      const countResources = (kind: string) =>
        process.getActiveResourcesInfo().filter((r) => r === kind).length;
      const url = transport === "tcp" ? tcpUrl : wsUrl;
      const baselineTimeouts = countResources("Timeout");
      const baselineSockets = countResources("TCPSocketWrap");

      let clientRef: Client | undefined;
      {
        await using client = new Client(
          url,
          {
            client_id: asClientID(
              `dispose-${transport}-${crypto.randomUUID()}`,
            ),
            keepalive: 1 as Seconds,
          },
          { reconnectTime: 100 as Milliseconds },
        );
        clientRef = client;
        for await (const packet of client.readable) {
          if (packet.type === ControlPacketType.ConnAck) {
            await new Promise((r) => setTimeout(r, 1_100));
            break;
          }
        }
      }
      assert(!clientRef.isConnected);
      await new Promise((r) => setTimeout(r, 50));
      assert(
        countResources("Timeout") <= baselineTimeouts,
        `expected no leaked Timeout handles after await using over ${transport}`,
      );
      assert(
        countResources("TCPSocketWrap") <= baselineSockets,
        `expected no leaked TCPSocketWrap handles after await using over ${transport}`,
      );
    });
  }
});
