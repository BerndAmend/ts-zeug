/**
 * MQTT over WebSocket in a real browser, against the Mosquitto broker that the
 * Node-side global setup started.
 */
import { expect, inject, test } from "vitest";
import "../browser_test_config.ts";
import { connectTcp } from "../helper/socket.ts";
import {
  asClientID,
  asTopic,
  asTopicFilter,
  Client,
  ControlPacketType,
  QoS,
} from "./mod.ts";
import type { Milliseconds, Seconds } from "./packets.ts";

test("MQTT over WebSocket round-trips a QoS 0 publish in the browser", async () => {
  const brokerUrl = inject("browserBrokerUrl");
  const client = new Client(
    brokerUrl,
    {
      client_id: asClientID(`browser-${crypto.randomUUID()}`),
      keepalive: 0 as Seconds,
    },
    { reconnectTime: 0 as Milliseconds },
  );
  const reader = client.readable.getReader();
  const nextPacket = async (expected: ControlPacketType) => {
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error(`timed out waiting for packet ${expected}`));
      }, 5_000);
    });
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      expect(done).toBe(false);
      if (!done && value.type === expected) {
        return value;
      }
    }
  };
  try {
    await nextPacket(ControlPacketType.ConnAck);
    await client.subscribe({
      subscriptions: [
        {
          topic: asTopicFilter("browser/topic"),
          qos: QoS.At_most_once_delivery,
        },
      ],
    });
    await client.publish({
      topic: asTopic("browser/topic"),
      payload: "hello from the browser",
      qos: QoS.At_most_once_delivery,
    });
    const pub = await nextPacket(ControlPacketType.Publish);
    if (pub.type !== ControlPacketType.Publish) {
      throw new Error("expected Publish packet");
    }
    expect(pub.payload).toBe("hello from the browser");
  } finally {
    try {
      reader.releaseLock();
    } finally {
      await client.close();
    }
  }
});

test("TCP transport fails cleanly in the browser via socket.browser stub", async () => {
  await expect(connectTcp("127.0.0.1", 1883)).rejects.toThrow(
    /not available in the browser/,
  );
});
