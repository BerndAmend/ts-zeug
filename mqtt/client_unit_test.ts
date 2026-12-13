/**
 * In-memory unit tests for MQTT 5.0 Client protocol compliance, backpressure,
 * reconnect handling, WebSocket fallback, and Mosquitto helper lifecycle.
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { DataReader, deadline } from "../helper/mod.ts";
import { assert, assertEquals, assertRejects } from "../test_util.ts";
import * as m from "./mod.ts";
import { Mosquitto } from "./Mosquitto.ts";

function mustReadFixedHeader(r: DataReader): m.FixedHeader {
  const h = m.readFixedHeader(r);
  assert(h !== undefined, "expected complete MQTT fixed header");
  return h;
}

type MockBrokerOptions = {
  protocol?: string;
  autoConnAck?: m.MakeSerializePacketType<m.ConnAckPacket> | false;
  onPacket?: (
    packet: m.AllPacket,
    ctx: MockBrokerHandle,
  ) => Promise<void> | void;
  onWritableClose?: () => Promise<void> | void;
};

type MockBrokerHandle = {
  sent: m.AllPacket[];
  send: (bytes: Uint8Array) => void;
  closeReadable: () => void;
  closedWritable: boolean;
  abortedWritable: boolean;
  wssClosed: boolean;
  attempts: number;
};

function installMockWebSocketStream(
  options: MockBrokerOptions = {},
): MockBrokerHandle {
  const handle: MockBrokerHandle = {
    sent: [],
    send: () => {
      throw new Error("broker readable not initialized");
    },
    closeReadable: () => {
      throw new Error("broker readable not initialized");
    },
    closedWritable: false,
    abortedWritable: false,
    wssClosed: false,
    attempts: 0,
  };

  vi.stubGlobal(
    "WebSocketStream",
    class {
      close() {
        handle.wssClosed = true;
      }
      opened: Promise<{
        protocol: string;
        readable: ReadableStream<Uint8Array>;
        writable: WritableStream<Uint8Array>;
      }>;
      constructor() {
        handle.attempts++;
        const readable = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              handle.send = (bytes) => {
                controller.enqueue(bytes);
              };
              handle.closeReadable = () => {
                controller.close();
              };
              if (options.autoConnAck !== false) {
                controller.enqueue(
                  m.serializeConnAckPacket(
                    options.autoConnAck ?? {},
                    new m.Writer(),
                  ),
                );
              }
            },
          },
          { highWaterMark: 1 },
        );

        const writable = new WritableStream<Uint8Array>({
          async write(bytes) {
            const reader = new DataReader(bytes);
            while (reader.hasMoreData) {
              const packet = m.deserializePacket(
                mustReadFixedHeader(reader),
                reader,
              );
              handle.sent.push(packet);
              await options.onPacket?.(packet, handle);
            }
          },
          async close() {
            handle.closedWritable = true;
            await options.onWritableClose?.();
          },
          abort() {
            handle.abortedWritable = true;
          },
        });

        this.opened = Promise.resolve({
          protocol: options.protocol ?? "mqtt",
          readable,
          writable,
        });
      }
    },
  );

  return handle;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MQTT Client protocol compliance", () => {
  test("blocks client PUBLISH with subscription_identifier", async () => {
    const broker = installMockWebSocketStream();
    await using client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    reader.releaseLock();

    await assertRejects(
      () =>
        client.publish({
          topic: m.asTopic("a/b"),
          properties: {
            // @ts-expect-error Client PUBLISH must not include subscription_identifier.
            subscription_identifier: [1],
          },
        }),
      Error,
      "subscription_identifier",
    );

    await assertRejects(
      () =>
        // @ts-expect-error Client PUBLISH must not include subscription_identifier.
        client.publishMany([
          {
            topic: m.asTopic("a/b"),
            properties: {
              subscription_identifier: [2],
            },
          },
        ]),
      Error,
      "subscription_identifier",
    );

    const publishes = broker.sent.filter(
      (p) => p.type === m.ControlPacketType.Publish,
    );
    assertEquals(publishes.length, 0);
  });

  test("enforces CONNACK capability flags in Client.subscribe()", async () => {
    const broker = installMockWebSocketStream({
      autoConnAck: {
        properties: {
          wildcard_subscription_available: false,
          subscription_identifiers_available: false,
          shared_subscription_available: false,
        },
      },
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.Subscribe) {
          ctx.send(
            m.serializeSubAckPacket(
              {
                packet_identifier: packet.packet_identifier,
                reason_codes: packet.subscriptions.map(
                  () => m.SubAckReasonCode.Granted_QoS_0,
                ),
              },
              new m.Writer(),
            ),
          );
        }
      },
    });
    await using client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    reader.releaseLock();

    await assertRejects(
      () =>
        client.subscribe({
          subscriptions: [{ topic: m.asTopicFilter("sensor/+/temp") }],
        }),
      Error,
      "wildcard subscriptions",
    );
    await assertRejects(
      () =>
        client.subscribe({
          subscriptions: [{ topic: m.asTopicFilter("sensor/#") }],
        }),
      Error,
      "wildcard subscriptions",
    );
    await assertRejects(
      () =>
        client.subscribe({
          subscriptions: [{ topic: m.asTopicFilter("sensor/temp") }],
          properties: { subscription_identifier: 42 },
        }),
      Error,
      "subscription identifiers",
    );
    await assertRejects(
      () =>
        client.subscribe({
          subscriptions: [{ topic: m.asTopicFilter("$share/group/sensor") }],
        }),
      Error,
      "shared subscriptions",
    );

    const ack = await client.subscribe({
      subscriptions: [{ topic: m.asTopicFilter("sensor/temp") }],
    });
    assertEquals(ack.reason_codes, [m.SubAckReasonCode.Granted_QoS_0]);
    const subscribes = broker.sent.filter(
      (p) => p.type === m.ControlPacketType.Subscribe,
    );
    assertEquals(subscribes.length, 1);
  });

  test("snapshots negotiated CONNECT parameters against post-connect mutations", async () => {
    const broker = installMockWebSocketStream();
    await using client = new m.Client(
      "ws://broker.invalid",
      {
        properties: {
          authentication_method: "SCRAM-SHA-256",
          topic_alias_maximum: 2,
          session_expiry_interval: 0 as m.Seconds,
        },
      },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Mutate connectPacket after CONNECT was already negotiated.
    client.connectPacket.properties = {
      authentication_method: "DIFFERENT",
      topic_alias_maximum: 100,
      session_expiry_interval: 60 as m.Seconds,
    };

    // Client.auth must validate against snapshotted SCRAM-SHA-256, not DIFFERENT.
    await assertRejects(
      () =>
        client.auth({
          reason_code: m.AuthReasonCode.Re_authenticate,
          properties: { authentication_method: "DIFFERENT" },
        }),
      Error,
      "SCRAM-SHA-256",
    );

    // Client.close must enforce snapshotted session_expiry_interval === 0.
    await assertRejects(
      () =>
        client.close({
          properties: { session_expiry_interval: 30 as m.Seconds },
        }),
      Error,
      "session_expiry_interval",
    );

    // Incoming topic alias 3 exceeds snapshotted topic_alias_maximum === 2.
    broker.send(
      m.serializePublishPacket(
        {
          topic: m.asTopic("a/b"),
          properties: { topic_alias: 3 },
        },
        new m.Writer(),
      ),
    );
    assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.ConnectionClosed,
    );
    reader.releaseLock();

    assertEquals(broker.sent.at(-1), {
      type: m.ControlPacketType.Disconnect,
      reason_code: m.DisconnectReasonCode.Topic_Alias_invalid,
    });
  });

  test("validates Enhanced Authentication (AUTH) during handshake and re-auth", async () => {
    const broker = installMockWebSocketStream({
      autoConnAck: false,
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.Connect) {
          ctx.send(
            m.serializeAuthPacket(
              {
                reason_code: m.AuthReasonCode.Continue_authentication,
                properties: {
                  authentication_method: "SASL-TEST",
                  authentication_data: Uint8Array.of(1, 2),
                },
              },
              new m.Writer(),
            ),
          );
        } else if (
          packet.type === m.ControlPacketType.Auth &&
          packet.reason_code === m.AuthReasonCode.Continue_authentication
        ) {
          ctx.send(m.serializeConnAckPacket({}, new m.Writer()));
        } else if (
          packet.type === m.ControlPacketType.Auth &&
          packet.reason_code === m.AuthReasonCode.Re_authenticate
        ) {
          ctx.send(
            m.serializeAuthPacket(
              {
                reason_code: m.AuthReasonCode.Success,
                properties: { authentication_method: "SASL-TEST" },
              },
              new m.Writer(),
            ),
          );
        }
      },
    });

    await using client = new m.Client(
      "ws://broker.invalid",
      { properties: { authentication_method: "SASL-TEST" } },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();

    // Receive initial challenge before CONNACK.
    const challenge = await reader.read();
    assertEquals(challenge.value?.type, m.ControlPacketType.Auth);

    // Reject Re_authenticate, Success, omitted reason_code, and mismatched method before CONNACK.
    await assertRejects(
      () =>
        client.auth({
          reason_code: m.AuthReasonCode.Re_authenticate,
          properties: { authentication_method: "SASL-TEST" },
        }),
      Error,
      "before CONNACK",
    );
    await assertRejects(
      () =>
        client.auth({
          reason_code: m.AuthReasonCode.Success,
          properties: { authentication_method: "SASL-TEST" },
        }),
      Error,
      "Invalid client AUTH reason code",
    );
    await assertRejects(
      () =>
        client.auth({
          properties: { authentication_method: "SASL-TEST" },
        }),
      Error,
      "Invalid client AUTH reason code",
    );
    await assertRejects(
      () =>
        client.auth({
          reason_code: m.AuthReasonCode.Continue_authentication,
          properties: { authentication_method: "WRONG" },
        }),
      Error,
      "SASL-TEST",
    );

    // Send valid Continue_authentication response.
    await client.auth({
      reason_code: m.AuthReasonCode.Continue_authentication,
      properties: {
        authentication_method: "SASL-TEST",
        authentication_data: Uint8Array.of(3, 4),
      },
    });
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Re-authenticate after CONNACK.
    await client.auth({
      reason_code: m.AuthReasonCode.Re_authenticate,
      properties: { authentication_method: "SASL-TEST" },
    });
    const reAuthAck = await reader.read();
    assertEquals(reAuthAck.value?.type, m.ControlPacketType.Auth);

    // Server sending client-only Re_authenticate must trigger Protocol_Error.
    broker.send(
      m.serializeAuthPacket(
        {
          reason_code: m.AuthReasonCode.Re_authenticate,
          properties: { authentication_method: "SASL-TEST" },
        },
        new m.Writer(),
      ),
    );
    assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.ConnectionClosed,
    );
    reader.releaseLock();
    assertEquals(broker.sent.at(-1), {
      type: m.ControlPacketType.Disconnect,
      reason_code: m.DisconnectReasonCode.Protocol_Error,
    });
  });

  test("rejects invalid server AUTH before CONNACK", async () => {
    installMockWebSocketStream({
      autoConnAck: false,
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.Connect) {
          ctx.send(
            m.serializeAuthPacket(
              {
                reason_code: m.AuthReasonCode.Success,
                properties: { authentication_method: "SASL-TEST" },
              },
              new m.Writer(),
            ),
          );
        }
      },
    });
    await using client = new m.Client(
      "ws://broker.invalid",
      { properties: { authentication_method: "SASL-TEST" } },
      { reconnectTime: null },
    );
    const events = await Array.fromAsync(client.readable);
    assertEquals(
      events.map((e) => e.type),
      [m.CustomPacketType.FailedConnectionAttempt],
    );
  });

  test("rejects Client.auth when authentication_method was not negotiated", async () => {
    installMockWebSocketStream();
    await using client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    reader.releaseLock();

    await assertRejects(
      () =>
        client.auth({
          reason_code: m.AuthReasonCode.Re_authenticate,
          properties: { authentication_method: "SCRAM" },
        }),
      Error,
      "authentication_method",
    );
  });

  test("distinguishes Topic_Alias_invalid vs Protocol_Error for incoming topic aliases", async () => {
    const broker = installMockWebSocketStream();
    await using client = new m.Client(
      "ws://broker.invalid",
      { properties: { topic_alias_maximum: 5 } },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Alias 2 is <= max (5), but has not been mapped yet and topic is empty -> Protocol_Error.
    broker.send(
      m.serializePublishPacket(
        {
          topic: "" as m.Topic,
          properties: { topic_alias: 2 },
        },
        new m.Writer(),
      ),
    );
    assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.ConnectionClosed,
    );
    reader.releaseLock();
    assertEquals(broker.sent.at(-1), {
      type: m.ControlPacketType.Disconnect,
      reason_code: m.DisconnectReasonCode.Protocol_Error,
    });
  });

  test("validates Client.close(disconnectPacket) before closing transport", async () => {
    const broker = installMockWebSocketStream({
      autoConnAck: { properties: { maximum_packet_size: 20 } },
    });
    const client = new m.Client(
      "ws://broker.invalid",
      { properties: { session_expiry_interval: 0 as m.Seconds } },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Server-only reason code
    await assertRejects(
      () =>
        client.close({
          reason_code: m.DisconnectReasonCode.Server_shutting_down,
        }),
      Error,
      "not permitted for a client",
    );
    // server_reference forbidden in client DISCONNECT
    await assertRejects(
      () =>
        client.close({
          reason_code: m.DisconnectReasonCode.Normal_disconnection,
          properties: { server_reference: "other.example" },
        }),
      Error,
      "server_reference",
    );
    // [MQTT-3.14.2-2] non-zero session_expiry_interval forbidden when CONNECT had 0
    await assertRejects(
      () =>
        client.close({
          properties: { session_expiry_interval: 10 as m.Seconds },
        }),
      Error,
      "session_expiry_interval",
    );
    // Oversized DISCONNECT packet should reject cleanly rather than silently omitting DISCONNECT
    await assertRejects(
      () =>
        client.close({
          properties: { reason_string: "x".repeat(50) },
        }),
      Error,
      "too large",
    );

    // Client is still connected after rejected close() calls!
    assert(client.isConnected);

    // Valid client DISCONNECT succeeds and closes gracefully.
    reader.releaseLock();
    await client.close({
      reason_code: m.DisconnectReasonCode.Disconnect_with_Will_Message,
    });
    assertEquals(broker.sent.at(-1), {
      type: m.ControlPacketType.Disconnect,
      reason_code: m.DisconnectReasonCode.Disconnect_with_Will_Message,
    });
    assert(broker.closedWritable);
    assert(!broker.abortedWritable);
  });

  test("validates SUBACK and UNSUBACK packet IDs and reason code counts", async () => {
    // 1. Unknown Packet Identifier
    {
      const broker = installMockWebSocketStream();
      await using client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );

      broker.send(
        m.serializeSubAckPacket(
          {
            packet_identifier: 99 as m.PacketIdentifier,
            reason_codes: [m.SubAckReasonCode.Granted_QoS_0],
          },
          new m.Writer(),
        ),
      );
      assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      reader.releaseLock();
      assertEquals(broker.sent.at(-1), {
        type: m.ControlPacketType.Disconnect,
        reason_code: m.DisconnectReasonCode.Protocol_Error,
      });
    }

    // 2. Mismatched reason code count for SUBACK
    {
      const broker = installMockWebSocketStream({
        onPacket(packet, ctx) {
          if (packet.type === m.ControlPacketType.Subscribe) {
            // 2 filters requested, broker responds with only 1 reason code
            ctx.send(
              m.serializeSubAckPacket(
                {
                  packet_identifier: packet.packet_identifier,
                  reason_codes: [m.SubAckReasonCode.Granted_QoS_0],
                },
                new m.Writer(),
              ),
            );
          }
        },
      });
      await using client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );

      await assertRejects(
        () =>
          client.subscribe({
            subscriptions: [
              { topic: m.asTopicFilter("a") },
              { topic: m.asTopicFilter("b") },
            ],
          }),
        Error,
        "Connection closed",
      );
      assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      reader.releaseLock();
      assertEquals(broker.sent.at(-1), {
        type: m.ControlPacketType.Disconnect,
        reason_code: m.DisconnectReasonCode.Protocol_Error,
      });
    }

    // 3. Wrong ACK type (UNSUBACK for SUBSCRIBE packet ID)
    {
      const broker = installMockWebSocketStream({
        onPacket(packet, ctx) {
          if (packet.type === m.ControlPacketType.Subscribe) {
            ctx.send(
              m.serializeUnsubAckPacket(
                {
                  packet_identifier: packet.packet_identifier,
                  reason_codes: [m.UnsubAckReasonCode.Success],
                },
                new m.Writer(),
              ),
            );
          }
        },
      });
      await using client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );

      await assertRejects(
        () =>
          client.subscribe({
            subscriptions: [{ topic: m.asTopicFilter("a") }],
          }),
        Error,
        "Connection closed",
      );
      assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
      reader.releaseLock();
      assertEquals(broker.sent.at(-1), {
        type: m.ControlPacketType.Disconnect,
        reason_code: m.DisconnectReasonCode.Protocol_Error,
      });
    }

    // 4. Reason code count mismatch for UNSUBACK
    {
      const broker = installMockWebSocketStream({
        onPacket(packet, ctx) {
          if (packet.type === m.ControlPacketType.Unsubscribe) {
            ctx.send(
              m.serializeUnsubAckPacket(
                {
                  packet_identifier: packet.packet_identifier,
                  reason_codes: [
                    m.UnsubAckReasonCode.Success,
                    m.UnsubAckReasonCode.Success,
                  ],
                },
                new m.Writer(),
              ),
            );
          }
        },
      });
      await using client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );

      await assertRejects(
        () => client.unsubscribe({ topic_filters: [m.asTopicFilter("a")] }),
        Error,
        "Connection closed",
      );
      assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
      reader.releaseLock();
      assertEquals(broker.sent.at(-1), {
        type: m.ControlPacketType.Disconnect,
        reason_code: m.DisconnectReasonCode.Protocol_Error,
      });
    }
  });

  test("rejects CONNACK session_present=true when clean_start is true", async () => {
    const broker = installMockWebSocketStream({
      autoConnAck: { session_present: true },
    });
    await using client = new m.Client(
      "ws://broker.invalid",
      { clean_start: true },
      { reconnectTime: null },
    );
    const events = await Array.fromAsync(client.readable);
    assertEquals(
      events.map((e) => e.type),
      [m.CustomPacketType.FailedConnectionAttempt],
    );
    assertEquals(broker.sent.at(-1), {
      type: m.ControlPacketType.Disconnect,
      reason_code: m.DisconnectReasonCode.Protocol_Error,
    });
  });

  test("rejects invalid Server DISCONNECT (session_expiry_interval or Disconnect_with_Will_Message)", async () => {
    for (const badDisconnect of [
      {
        reason_code: m.DisconnectReasonCode.Normal_disconnection,
        properties: { session_expiry_interval: 10 as m.Seconds },
      },
      {
        reason_code: m.DisconnectReasonCode.Disconnect_with_Will_Message,
      },
    ]) {
      const broker = installMockWebSocketStream();
      await using client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      broker.send(m.serializeDisconnectPacket(badDisconnect, new m.Writer()));
      assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      reader.releaseLock();
      assertEquals(broker.sent.at(-1), {
        type: m.ControlPacketType.Disconnect,
        reason_code: m.DisconnectReasonCode.Protocol_Error,
      });
    }
  });

  test("rejects WebSocketStream when server does not select 'mqtt' subprotocol", async () => {
    const broker = installMockWebSocketStream({ protocol: "" });
    await assertRejects(
      () => m.connectLowLevel("ws://broker.invalid"),
      Error,
      "subprotocol",
    );
    assert(broker.wssClosed);
  });

  test("WebSocket fallback waits for open, enforces 'mqtt' subprotocol, and honors AbortSignal", async () => {
    vi.stubGlobal("WebSocketStream", undefined);

    class FakeWebSocket extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;

      readyState = FakeWebSocket.CONNECTING;
      binaryType = "blob";
      protocol = "";
      closed = false;
      bufferedAmount = 0;
      static instances: FakeWebSocket[] = [];

      constructor(
        public readonly url: string,
        public readonly requestedProtocols?: string | string[],
      ) {
        super();
        FakeWebSocket.instances.push(this);
      }

      openWith(protocol: string) {
        this.protocol = protocol;
        this.readyState = FakeWebSocket.OPEN;
        this.dispatchEvent(new Event("open"));
      }

      close() {
        this.closed = true;
        this.readyState = FakeWebSocket.CLOSED;
        this.dispatchEvent(
          Object.assign(new Event("close"), { wasClean: true }),
        );
      }

      send() {
        // no-op
      }
    }

    vi.stubGlobal("WebSocket", FakeWebSocket);

    // 1. Waits for open and succeeds when protocol === "mqtt"
    let resolved = false;
    const p1 = m.connectLowLevel("ws://broker.invalid").then((conn) => {
      resolved = true;
      return conn;
    });
    await Promise.resolve();
    assert(!resolved);
    const ws1 = FakeWebSocket.instances.at(-1);
    assert(ws1);
    assertEquals(ws1.requestedProtocols, "mqtt");
    ws1.openWith("mqtt");
    const conn = await p1;
    assert(resolved);
    await conn.writable.close();

    // 2. Rejects and closes socket when server selects wrong subprotocol
    const p2 = m.connectLowLevel("ws://broker.invalid");
    const ws2 = FakeWebSocket.instances.at(-1);
    assert(ws2);
    ws2.openWith("chat");
    await assertRejects(() => p2, Error, "subprotocol");
    assert(ws2.closed);

    // 3. Aborts while connecting and closes socket
    const ac = new AbortController();
    const p3 = m.connectLowLevel("ws://broker.invalid", { signal: ac.signal });
    const ws3 = FakeWebSocket.instances.at(-1);
    assert(ws3);
    ac.abort(new Error("cancelled"));
    await assertRejects(() => p3, Error, "cancelled");
    assert(ws3.closed);
  });

  test("graceful Client.close() uses transport close and emits nothing after CloseLocally", async () => {
    const releaseDisconnectWrite = Promise.withResolvers<undefined>();
    const broker = installMockWebSocketStream({
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.Disconnect) {
          // Send a PUBLISH while DISCONNECT is still flushing.
          ctx.send(
            m.serializePublishPacket(
              { topic: m.asTopic("late/msg"), payload: "should-not-appear" },
              new m.Writer(),
            ),
          );
          return releaseDisconnectWrite.promise;
        }
      },
    });
    const client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const stream = client.readable;
    const reader = stream.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    const closePromise = client.close();
    // Give the read loop a chance to process the late PUBLISH while DISCONNECT is pending.
    await new Promise((r) => setTimeout(r, 20));
    releaseDisconnectWrite.resolve(undefined);

    const remaining: (m.AllPacket | m.CustomPackets)[] = [];
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      remaining.push(next.value);
    }
    reader.releaseLock();
    await closePromise;

    assertEquals(
      remaining.map((p) => p.type),
      [m.CustomPacketType.CloseLocally],
    );
    assert(broker.closedWritable);
    assert(!broker.abortedWritable);
  });

  test("protocol handling (subscribe/unsubscribe) continues while readable is unread or cancelled until explicit close()", async () => {
    const broker = installMockWebSocketStream({
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.Subscribe) {
          ctx.send(
            m.serializeSubAckPacket(
              {
                packet_identifier: packet.packet_identifier,
                reason_codes: [m.SubAckReasonCode.Granted_QoS_0],
              },
              new m.Writer(),
            ),
          );
        } else if (packet.type === m.ControlPacketType.Unsubscribe) {
          ctx.send(
            m.serializeUnsubAckPacket(
              {
                packet_identifier: packet.packet_identifier,
                reason_codes: [m.UnsubAckReasonCode.Success],
              },
              new m.Writer(),
            ),
          );
        }
      },
    });

    const client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Enqueue publishes without reading them from client.readable.
    broker.send(
      m.serializePublishPacket(
        { topic: m.asTopic("bp/1"), payload: "1" },
        new m.Writer(),
      ),
    );
    broker.send(
      m.serializePublishPacket(
        { topic: m.asTopic("bp/2"), payload: "2" },
        new m.Writer(),
      ),
    );
    await new Promise((r) => setTimeout(r, 20));

    // subscribe() and unsubscribe() still complete immediately while readable has unread packets.
    const subAck = await deadline(
      client.subscribe({ subscriptions: [{ topic: m.asTopicFilter("bp/#") }] }),
      1000,
    );
    assertEquals(subAck.reason_codes, [m.SubAckReasonCode.Granted_QoS_0]);

    const unsubAck = await deadline(
      client.unsubscribe({ topic_filters: [m.asTopicFilter("bp/#")] }),
      1000,
    );
    assertEquals(unsubAck.reason_codes, [m.UnsubAckReasonCode.Success]);

    // Cancelling client.readable must NOT auto-close Client; protocol handling and explicit close() still work.
    await reader.cancel();
    assert(client.isConnected);
    const subAckAfterCancel = await deadline(
      client.subscribe({ subscriptions: [{ topic: m.asTopicFilter("bp/#") }] }),
      1000,
    );
    assertEquals(subAckAfterCancel.reason_codes, [
      m.SubAckReasonCode.Granted_QoS_0,
    ]);

    await client.close();
    assert(!client.isConnected);
    assertEquals(broker.sent.at(-1)?.type, m.ControlPacketType.Disconnect);
  });

  test("sequential subscribe() inside for-await does not deadlock when a retained PUBLISH arrives", async () => {
    installMockWebSocketStream({
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.Subscribe) {
          ctx.send(
            m.serializeSubAckPacket(
              {
                packet_identifier: packet.packet_identifier,
                reason_codes: [m.SubAckReasonCode.Granted_QoS_0],
              },
              new m.Writer(),
            ),
          );
          ctx.send(
            m.serializePublishPacket(
              {
                topic: m.asTopic("retained/topic"),
                payload: "value",
                retain: true,
              },
              new m.Writer(),
            ),
          );
        }
      },
    });

    await using client = new m.Client(
      "ws://broker.invalid",
      { keepalive: 5 as m.Seconds },
      { reconnectTime: null },
    );

    let receivedRetained = 0;
    for await (const packet of client.readable) {
      if (packet.type === m.ControlPacketType.ConnAck) {
        await deadline(
          client.subscribe({
            subscriptions: [{ topic: m.asTopicFilter("a/#") }],
          }),
          1000,
        );
        // The first subscribe triggered a retained PUBLISH (filling highWaterMark to 0);
        // a second subscribe inside the same handler must still resolve immediately.
        await deadline(
          client.subscribe({
            subscriptions: [{ topic: m.asTopicFilter("b/#") }],
          }),
          1000,
        );
      } else if (packet.type === m.ControlPacketType.Publish) {
        receivedRetained++;
        if (receivedRetained === 2) break;
      }
    }
    assertEquals(receivedRetained, 2);
  });

  test("Keep-Alive PINGRESP is still processed while readable stream is backpressured", async () => {
    vi.useFakeTimers();
    const broker = installMockWebSocketStream({
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.PingReq) {
          ctx.send(Uint8Array.of(0xd0, 0x00)); // PINGRESP
        }
      },
    });

    const client = new m.Client(
      "ws://broker.invalid",
      { keepalive: 2 as m.Seconds },
      { reconnectTime: null },
    );
    // Do NOT read ConnAck (readable stays backpressured with desiredSize === 0).
    await vi.advanceTimersByTimeAsync(10);
    assert(client.isConnected);

    // Advance across multiple keepalive cycles -> PINGRESP must be read each time so
    // the connection stays alive instead of failing with PingFailed.
    await vi.advanceTimersByTimeAsync(6_000);
    assert(client.isConnected);
    const pingCount = broker.sent.filter(
      (p) => p.type === m.ControlPacketType.PingReq,
    ).length;
    assert(pingCount >= 2, `expected >= 2 PINGREQ packets, got ${pingCount}`);

    await client.close();
    assertEquals(vi.getTimerCount(), 0);
  });

  test("Client.close() does not deadlock when readable stream is backpressured", async () => {
    installMockWebSocketStream();
    const client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    // Do NOT read ConnAck from client.readable (desiredSize === 0).
    await new Promise((r) => setTimeout(r, 20));
    assert(client.isConnected);
    await deadline(client.close(), 1000);
    assert(!client.isConnected);
  });

  test("Keep-Alive enforces bounded PINGRESP timeout for large keepalive and reports PINGREQ write errors", async () => {
    vi.useFakeTimers();
    const broker = installMockWebSocketStream();
    const client = new m.Client(
      "ws://broker.invalid",
      { keepalive: 600 as m.Seconds },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Advance to first PINGREQ (~599.9s).
    await vi.advanceTimersByTimeAsync(600_000);
    assert(
      broker.sent.some((p) => p.type === m.ControlPacketType.PingReq),
      "expected PINGREQ to be sent",
    );

    // No PINGRESP arrives -> must fail after bounded 15s timeout (NOT 600s!).
    await vi.advanceTimersByTimeAsync(15_000);
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.PingFailed,
    );
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.ConnectionClosed,
    );
    reader.releaseLock();
    await client.close();
  });

  test("Keep-Alive bypasses publish queue limit and reports Error on transport write failure", async () => {
    vi.useFakeTimers();

    // 1. PINGREQ bypasses the 16 MiB publish queue cap so publish pressure does not kill the connection;
    //    meanwhile a single oversized publish exceeding 16 MiB is rejected immediately.
    {
      const holdWrite = Promise.withResolvers<undefined>();
      let blockNextWrite = false;
      const broker = installMockWebSocketStream({
        onPacket(packet, ctx) {
          if (blockNextWrite && packet.type === m.ControlPacketType.Publish) {
            return holdWrite.promise;
          }
          if (packet.type === m.ControlPacketType.PingReq) {
            ctx.send(Uint8Array.of(0xd0, 0x00)); // PINGRESP
          }
        },
      });
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 2 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );

      // First packet exceeding 16 MiB is rejected even when queue is empty
      await assertRejects(
        () =>
          client.publish({
            topic: m.asTopic("too-big"),
            payload: new Uint8Array(16 * 1024 * 1024 + 1),
          }),
        Error,
        "exceeded its limit",
      );

      blockNextWrite = true;
      const activePub = client.publish({
        topic: m.asTopic("fill"),
        payload: new Uint8Array(1024),
      });
      void activePub.catch(() => undefined);
      await Promise.resolve();
      const fillPub = client.publish({
        topic: m.asTopic("fill"),
        payload: new Uint8Array(16 * 1024 * 1024 - 2048),
      });
      void fillPub.catch(() => undefined);

      // PINGREQ is queued without failing even though publish queue is near cap.
      await vi.advanceTimersByTimeAsync(2_000);
      assert(client.isConnected);
      holdWrite.resolve(undefined);
      await vi.advanceTimersByTimeAsync(200);
      assert(
        broker.sent.some((p) => p.type === m.ControlPacketType.PingReq),
        "expected PINGREQ to be flushed once transport unblocks",
      );
      reader.releaseLock();
      await client.close();
    }

    // 2. Transport write failure on PINGREQ reports Error and closes connection
    {
      installMockWebSocketStream({
        onPacket(packet) {
          if (packet.type === m.ControlPacketType.PingReq) {
            return Promise.reject(new Error("transport broken"));
          }
        },
      });
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 1 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      reader.releaseLock();
      await client.close();
    }
  });

  test("accepts compact server AUTH (0x00 Success, F0 00) and rejects server-only client DISCONNECT codes", async () => {
    const broker = installMockWebSocketStream();
    await using client = new m.Client(
      "ws://broker.invalid",
      {
        properties: { authentication_method: "SCRAM-SHA-256" },
      },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Compact 2-byte AUTH Success (0xF0 0x00) per MQTT 5.0 §3.15.2.1
    broker.send(Uint8Array.of(0xf0, 0x00));
    const authPacket = (await reader.read()).value;
    assertEquals(authPacket, {
      type: m.ControlPacketType.Auth,
    });
    assert(client.isConnected);

    // Server-only DISCONNECT reason codes (MQTT 5.0 Table 3-13) must be rejected on client.close()
    for (const serverOnlyCode of [
      m.DisconnectReasonCode.Retain_not_supported,
      m.DisconnectReasonCode.Maximum_connect_time,
      m.DisconnectReasonCode.Subscription_Identifiers_not_supported,
      m.DisconnectReasonCode.Wildcard_Subscriptions_not_supported,
    ]) {
      await assertRejects(
        () => client.close({ reason_code: serverOnlyCode }),
        Error,
        "not permitted for a client",
      );
    }
    assert(client.isConnected);
    reader.releaseLock();
  });

  test("stops immediately without reconnecting on permanent local configuration errors", async () => {
    const broker = installMockWebSocketStream();

    // Unsupported protocol
    {
      const client = new m.Client(
        "http://broker.invalid",
        {},
        { reconnectTime: 10 as m.Milliseconds },
      );
      const events = await Array.fromAsync(client.readable);
      assertEquals(
        events.map((e) => e.type),
        [m.CustomPacketType.FailedConnectionAttempt],
      );
      assertEquals(broker.attempts, 0);
      await client.close();
    }

    // Invalid connectTimeout
    {
      const client = new m.Client(
        "ws://broker.invalid",
        {},
        {
          reconnectTime: 10 as m.Milliseconds,
          connectTimeout: -1 as m.Milliseconds,
        },
      );
      const events = await Array.fromAsync(client.readable);
      assertEquals(
        events.map((e) => e.type),
        [m.CustomPacketType.FailedConnectionAttempt],
      );
      assertEquals(broker.attempts, 0);
      await client.close();
    }

    // Invalid CONNECT packet (authentication_data without authentication_method)
    {
      const client = new m.Client(
        "ws://broker.invalid",
        { properties: { authentication_data: Uint8Array.of(1) } },
        { reconnectTime: 10 as m.Milliseconds },
      );
      const events = await Array.fromAsync(client.readable);
      assertEquals(
        events.map((e) => e.type),
        [m.CustomPacketType.FailedConnectionAttempt],
      );
      assertEquals(broker.attempts, 0);
      await client.close();
    }
  });

  test("stops reconnecting on permanent server DISCONNECT reasons, retries on transient ones", async () => {
    for (const reason of [
      m.DisconnectReasonCode.Session_taken_over,
      m.DisconnectReasonCode.Not_authorized,
      m.DisconnectReasonCode.Server_moved,
      m.DisconnectReasonCode.Use_another_server,
    ]) {
      const broker = installMockWebSocketStream();
      const client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: 10 as m.Milliseconds },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      broker.send(
        m.serializeDisconnectPacket({ reason_code: reason }, new m.Writer()),
      );
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.Disconnect,
      );
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionRefused,
      );
      assert((await reader.read()).done);
      assertEquals(broker.attempts, 1);
      reader.releaseLock();
      await client.close();
    }

    // Transient Server_busy and Administrative_action (e.g. broker maintenance/restart) still reconnect.
    for (const transientReason of [
      m.DisconnectReasonCode.Server_busy,
      m.DisconnectReasonCode.Administrative_action,
    ]) {
      const broker = installMockWebSocketStream();
      const client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: 10 as m.Milliseconds },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      broker.send(
        m.serializeDisconnectPacket(
          { reason_code: transientReason },
          new m.Writer(),
        ),
      );
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.Disconnect,
      );
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      assertEquals(
        (await deadline(reader.read(), 500)).value?.type,
        m.ControlPacketType.ConnAck,
      );
      assertEquals(broker.attempts, 2);
      reader.releaseLock();
      await client.close();
    }
  });

  test("keeps explicit outgoing topic aliases isolated from automatic aliasing", async () => {
    const broker = installMockWebSocketStream({
      autoConnAck: { properties: { topic_alias_maximum: 2 } },
    });
    await using client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    reader.releaseLock();

    // 1. Register explicit alias 1
    await client.publish({
      topic: m.asTopic("explicit/one"),
      properties: { topic_alias: 1 },
      payload: "e1",
    });
    // 2. Auto-aliased publishes must NOT overwrite alias 1; they should use alias 2.
    await client.publish({ topic: m.asTopic("auto/a"), payload: "a1" });
    await client.publish({ topic: m.asTopic("auto/a"), payload: "a2" });
    await client.publish({ topic: m.asTopic("auto/b"), payload: "b1" });
    // 3. Explicit alias 1 is still intact for alias-only publish.
    await client.publish({
      topic: "" as m.Topic,
      properties: { topic_alias: 1 },
      payload: "e2",
    });
    // 4. Take over alias 2 explicitly as well -> all slots are now reserved,
    //    so auto publishes must fall back to full topic with no topic_alias.
    await client.publish({
      topic: m.asTopic("explicit/two"),
      properties: { topic_alias: 2 },
      payload: "e3",
    });
    await client.publish({ topic: m.asTopic("auto/b"), payload: "b2" });

    const publishes = broker.sent
      .filter(
        (p): p is m.PublishPacket => p.type === m.ControlPacketType.Publish,
      )
      .map((p) => [p.topic, p.properties?.topic_alias]);

    assertEquals(publishes, [
      ["explicit/one", 1],
      ["auto/a", 2],
      ["", 2],
      ["auto/b", 2],
      ["", 1],
      ["explicit/two", 2],
      ["auto/b", undefined],
    ]);
  });

  test("TopicAliasMapper intrusive LRU preserves exact eviction order, touch-before-full, and sparse high maximum", () => {
    // 1. Touch before capacity is reached must promote the touched alias ahead of older ones.
    {
      const mapper = new m.TopicAliasMapper();
      mapper.maximum = 3;
      const out: m.AliasPreview = { topic_alias: 0 };

      assertEquals(mapper.previewPublishInto("a", out), true);
      assertEquals(out, { topic: undefined, topic_alias: 1 });
      mapper.commitPublish("a", out);

      assertEquals(mapper.previewPublishInto("b", out), true);
      assertEquals(out, { topic: undefined, topic_alias: 2 });
      mapper.commitPublish("b", out);

      // Touch "a" BEFORE alias 3 is allocated -> LRU order becomes [2("b"), 1("a")].
      assertEquals(mapper.previewPublishInto("a", out), true);
      assertEquals(out, { topic: "", topic_alias: 1 });
      mapper.commitPublish("a", out);

      // Fill remaining slot 3 -> LRU order becomes [2("b"), 1("a"), 3("c")].
      assertEquals(mapper.previewPublishInto("c", out), true);
      assertEquals(out, { topic: undefined, topic_alias: 3 });
      mapper.commitPublish("c", out);

      // Next new topic must evict alias 2 ("b"), NOT alias 1 ("a").
      assertEquals(mapper.previewPublishInto("d", out), true);
      assertEquals(out, { topic: undefined, topic_alias: 2 });
      mapper.commitPublish("d", out);

      assertEquals(mapper.previewPublish("a"), { topic: "", topic_alias: 1 });
      assertEquals(mapper.previewPublish("c"), { topic: "", topic_alias: 3 });
      assertEquals(mapper.previewPublish("d"), { topic: "", topic_alias: 2 });
      // "b" was evicted so previewing it returns the current LRU (alias 1).
      assertEquals(mapper.previewPublish("b"), { topic_alias: 1 });
    }

    // 2. Unlinking head, middle, tail, and sole element via reserveExplicit.
    {
      const mapper = new m.TopicAliasMapper();
      mapper.maximum = 4;
      for (const topic of ["a", "b", "c", "d"]) {
        mapper.preparePublish(topic);
      }
      // LRU is [1("a"), 2("b"), 3("c"), 4("d")]
      mapper.reserveExplicit(2); // unlink middle -> [1, 3, 4]
      mapper.reserveExplicit(1); // unlink head -> [3, 4]
      mapper.reserveExplicit(4); // unlink tail -> [3]
      assertEquals(mapper.previewPublish("e"), { topic_alias: 3 });
      mapper.preparePublish("e");
      assertEquals(mapper.previewPublish("e"), { topic: "", topic_alias: 3 });
      mapper.reserveExplicit(3); // unlink sole element -> empty
      const out: m.AliasPreview = { topic_alias: 99 };
      assertEquals(mapper.previewPublishInto("f", out), false);
      assertEquals(mapper.previewPublish("f"), undefined);
    }

    // 3. Sparse high topic_alias_maximum (65535) with few active aliases & explicit high alias.
    {
      const mapper = new m.TopicAliasMapper();
      mapper.maximum = 65535;
      mapper.reserveExplicit(65000);
      const out: m.AliasPreview = { topic_alias: 0 };
      for (let i = 1; i <= 10; i++) {
        assertEquals(mapper.previewPublishInto(`t/${i}`, out), true);
        assertEquals(out.topic, undefined);
        assertEquals(out.topic_alias, i);
        mapper.commitPublish(`t/${i}`, out);
      }
      for (let i = 1; i <= 10; i++) {
        assertEquals(mapper.previewPublishInto(`t/${i}`, out), true);
        assertEquals(out.topic, "");
        assertEquals(out.topic_alias, i);
      }
      // Manual commit of sparse high alias grows cleanly and unlinks cleanly.
      mapper.commitPublish("sparse/high", { topic_alias: 50000 });
      assertEquals(mapper.previewPublish("sparse/high"), {
        topic: "",
        topic_alias: 50000,
      });
      mapper.reserveExplicit(50000);
      assertEquals(mapper.previewPublish("sparse/high"), { topic_alias: 11 });
      mapper.reset();
      assertEquals(mapper.previewPublish("t/1"), { topic_alias: 1 });
    }

    // 4. Deterministic differential check against a reference Map-based LRU oracle.
    {
      const max = 6;
      const mapper = new m.TopicAliasMapper();
      mapper.maximum = max;

      const refAliasToTopic = new Map<number, string>();
      const refTopicToAlias = new Map<string, number>();
      const refReserved = new Set<number>();
      let refNextAlias = 1;
      const refPreview = (topic: string): m.AliasPreview | undefined => {
        const existing = refTopicToAlias.get(topic);
        if (existing !== undefined) return { topic: "", topic_alias: existing };
        if (refAliasToTopic.size + refReserved.size < max) {
          while (
            refNextAlias <= max &&
            (refReserved.has(refNextAlias) || refAliasToTopic.has(refNextAlias))
          ) {
            refNextAlias++;
          }
          if (refNextAlias <= max) return { topic_alias: refNextAlias };
        }
        const lru = refAliasToTopic.keys().next().value;
        return lru === undefined ? undefined : { topic_alias: lru };
      };
      const refCommit = (topic: string, preview: m.AliasPreview) => {
        const alias = preview.topic_alias;
        const old = refTopicToAlias.get(topic);
        if (old !== undefined && old !== alias) {
          refAliasToTopic.delete(old);
          if (old < refNextAlias) refNextAlias = old;
        }
        const prev = refAliasToTopic.get(alias);
        if (prev !== topic) {
          if (prev !== undefined) refTopicToAlias.delete(prev);
          refTopicToAlias.set(topic, alias);
        }
        refAliasToTopic.delete(alias);
        refAliasToTopic.set(alias, topic);
        if (alias === refNextAlias) refNextAlias++;
      };

      const topics = ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"];
      const out: m.AliasPreview = { topic_alias: 0 };
      let seed = 0x1234_5678;
      const rand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed;
      };
      for (let step = 0; step < 300; step++) {
        if (step === 100) {
          mapper.reserveExplicit(3);
          refReserved.add(3);
          const existing = refAliasToTopic.get(3);
          if (existing !== undefined) {
            refAliasToTopic.delete(3);
            refTopicToAlias.delete(existing);
          }
        } else if (step === 200) {
          mapper.reset();
          refAliasToTopic.clear();
          refTopicToAlias.clear();
          refReserved.clear();
          refNextAlias = 1;
        }
        const topic = topics[rand() % topics.length] ?? "t0";
        const expected = refPreview(topic);
        const actual = mapper.previewPublish(topic);
        assertEquals(actual, expected, `step ${step} topic=${topic}`);
        const hasInto = mapper.previewPublishInto(topic, out);
        assertEquals(hasInto, expected !== undefined);
        if (expected) {
          assertEquals(out.topic_alias, expected.topic_alias);
          assertEquals(out.topic, expected.topic);
          mapper.commitPublish(topic, out);
          refCommit(topic, expected);
        }
      }
    }
  });

  test("Keep-Alive defers PINGREQ during active outbound traffic per MQTT 5.0 §3.1.2.10", async () => {
    vi.useFakeTimers();
    const broker = installMockWebSocketStream({
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.PingReq) {
          ctx.send(Uint8Array.of(0xd0, 0x00));
        }
      },
    });
    const client = new m.Client(
      "ws://broker.invalid",
      { keepalive: 4 as m.Seconds },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    const pingCount = () =>
      broker.sent.filter((p) => p.type === m.ControlPacketType.PingReq).length;

    // Publish every 2s across 7.5s (nearly 2 full 4s keepalive intervals).
    await vi.advanceTimersByTimeAsync(2_000);
    await client.publish({ topic: m.asTopic("hb/1"), payload: "1" });
    await vi.advanceTimersByTimeAsync(2_000);
    assertEquals(pingCount(), 0, "outbound publish at 2s should defer PINGREQ");

    await vi.advanceTimersByTimeAsync(1_500);
    await client.publish({ topic: m.asTopic("hb/2"), payload: "2" });
    await vi.advanceTimersByTimeAsync(2_000);
    assertEquals(
      pingCount(),
      0,
      "outbound publish at 5.5s should continue deferring PINGREQ",
    );

    // Stop publishing -> PINGREQ must fire once idle for keepalive interval (~3.9s since 5.5s).
    await vi.advanceTimersByTimeAsync(2_000);
    assertEquals(pingCount(), 1, "PINGREQ should fire after outbound idle");
    assert(client.isConnected);

    reader.releaseLock();
    await client.close();
    assertEquals(vi.getTimerCount(), 0);
  });

  test("publishMany handles empty, single-batch, >256KiB multi-chunk, and multi-batch rejection safely", async () => {
    // 1. Empty, single-batch, and >256KiB multi-chunk (retaining raw chunks in sink to verify ownership safety).
    {
      const retainedChunks: Uint8Array[] = [];
      const parsed: m.PublishPacket[] = [];
      vi.stubGlobal(
        "WebSocketStream",
        class {
          opened = Promise.resolve({
            protocol: "mqtt",
            readable: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  m.serializeConnAckPacket(
                    { properties: { topic_alias_maximum: 4 } },
                    new m.Writer(),
                  ),
                );
              },
            }),
            writable: new WritableStream<Uint8Array>({
              write(bytes) {
                // Retain the exact Uint8Array reference without copying.
                retainedChunks.push(bytes);
              },
            }),
          });
        },
      );
      await using client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      reader.releaseLock();

      // Empty iterable
      await client.publishMany([]);

      // Single-batch small publishes
      await client.publishMany(
        Array.from({ length: 20 }, (_, i) => ({
          topic: m.asTopic(`batch/${i % 3}`),
          payload: `msg-${i}`,
        })),
      );

      // >256 KiB batch (6 x 64 KiB = 384 KiB) split across multiple transport chunks
      const largePayloads = Array.from({ length: 6 }, (_, i) =>
        new Uint8Array(64 * 1024).fill(i + 1),
      );
      await client.publishMany(
        largePayloads.map((payload, i) => ({
          topic: m.asTopic(`large/${i}`),
          payload,
        })),
      );

      // Decode all retained chunks AFTER all writes completed to ensure no buffer aliasing occurred.
      for (const chunk of retainedChunks) {
        const dr = new DataReader(chunk);
        while (dr.hasMoreData) {
          const pkt = m.deserializePacket(mustReadFixedHeader(dr), dr);
          if (pkt.type === m.ControlPacketType.Publish) parsed.push(pkt);
        }
      }
      assertEquals(parsed.length, 26);
      assertEquals(parsed[0]?.payload, "msg-0");
      assertEquals(parsed[19]?.payload, "msg-19");
      for (let i = 0; i < 6; i++) {
        const payload = parsed[20 + i]?.payload;
        assert(payload instanceof DataReader);
        const bytes = payload.asUint8Array();
        assertEquals(bytes.byteLength, 64 * 1024);
        assertEquals(bytes[0], i + 1);
        assertEquals(bytes[64 * 1024 - 1], i + 1);
      }
    }

    // 2. Multi-batch (distinct promises): first packet queued, second exceeds queue cap,
    //    and third throws synchronously -> must reject cleanly with zero unhandled rejections.
    {
      const holdWrite = Promise.withResolvers<undefined>();
      installMockWebSocketStream({
        onPacket(packet) {
          if (packet.type === m.ControlPacketType.Publish) {
            return holdWrite.promise;
          }
        },
      });
      await using client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      reader.releaseLock();

      function* failingMultiPromiseBatch(): Generator<m.ClientPublishPacket> {
        yield { topic: m.asTopic("ok/1"), payload: "first" };
        // Exceeds MAX_QUEUED_BYTES -> returns a distinct rejected Promise
        yield {
          topic: m.asTopic("too/big"),
          payload: new Uint8Array(16 * 1024 * 1024 + 1),
        };
        // Synchronous throw after two distinct promises have been collected
        throw new Error("iterator failed");
      }

      await assertRejects(
        () => client.publishMany(failingMultiPromiseBatch()),
        Error,
        "iterator failed",
      );

      // Multi-promise without sync throw -> rejects with queue limit error
      await assertRejects(
        () =>
          client.publishMany([
            { topic: m.asTopic("ok/2"), payload: "second" },
            {
              topic: m.asTopic("too/big"),
              payload: new Uint8Array(16 * 1024 * 1024 + 1),
            },
          ]),
        Error,
        "exceeded its limit",
      );

      holdWrite.resolve(undefined);
    }
  });

  test("resolves incoming topic alias array lookups including high aliases and resets on reconnect", async () => {
    const broker = installMockWebSocketStream();
    await using client = new m.Client(
      "ws://broker.invalid",
      { properties: { topic_alias_maximum: 1000 } },
      { reconnectTime: 10 as m.Milliseconds },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Register alias 1 and sparse high alias 500, then resolve alias-only publishes and remap alias 1.
    broker.send(
      m.serializePublishPacket(
        {
          topic: m.asTopic("sensor/a"),
          payload: "1",
          properties: { topic_alias: 1 },
        },
        new m.Writer(),
      ),
    );
    broker.send(
      m.serializePublishPacket(
        {
          topic: m.asTopic("sensor/high"),
          payload: "2",
          properties: { topic_alias: 500 },
        },
        new m.Writer(),
      ),
    );
    broker.send(
      m.serializePublishPacket(
        {
          topic: "" as m.Topic,
          payload: "3",
          properties: { topic_alias: 1 },
        },
        new m.Writer(),
      ),
    );
    broker.send(
      m.serializePublishPacket(
        {
          topic: "" as m.Topic,
          payload: "4",
          properties: { topic_alias: 500 },
        },
        new m.Writer(),
      ),
    );
    broker.send(
      m.serializePublishPacket(
        {
          topic: m.asTopic("sensor/remapped"),
          payload: "5",
          properties: { topic_alias: 1 },
        },
        new m.Writer(),
      ),
    );
    broker.send(
      m.serializePublishPacket(
        {
          topic: "" as m.Topic,
          payload: "6",
          properties: { topic_alias: 1 },
        },
        new m.Writer(),
      ),
    );

    const topics: string[] = [];
    for (let i = 0; i < 6; i++) {
      const next = (await reader.read()).value;
      assert(next?.type === m.ControlPacketType.Publish);
      topics.push(next.topic);
    }
    assertEquals(topics, [
      "sensor/a",
      "sensor/high",
      "sensor/a",
      "sensor/high",
      "sensor/remapped",
      "sensor/remapped",
    ]);

    // Trigger reconnect; previously mapped aliases must be cleared on the new connection.
    broker.closeReadable();
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.ConnectionClosed,
    );
    assertEquals(
      (await deadline(reader.read(), 500)).value?.type,
      m.ControlPacketType.ConnAck,
    );

    broker.send(
      m.serializePublishPacket(
        {
          topic: "" as m.Topic,
          payload: "stale",
          properties: { topic_alias: 1 },
        },
        new m.Writer(),
      ),
    );
    assertEquals((await reader.read()).value?.type, m.CustomPacketType.Error);
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.ConnectionClosed,
    );
    reader.releaseLock();
    assertEquals(broker.sent.at(-1), {
      type: m.ControlPacketType.Disconnect,
      reason_code: m.DisconnectReasonCode.Protocol_Error,
    });
  });

  test("subscribe() handles SUBACK arriving before write settles and frees packet ID on write failure", async () => {
    const releaseWrite = Promise.withResolvers<undefined>();
    let failNextSubscribe = false;
    installMockWebSocketStream({
      onPacket(packet, ctx) {
        if (packet.type === m.ControlPacketType.Subscribe) {
          if (failNextSubscribe) {
            return Promise.reject(new Error("subscribe write failed"));
          }
          // Send SUBACK immediately while the transport write promise is still pending.
          ctx.send(
            m.serializeSubAckPacket(
              {
                packet_identifier: packet.packet_identifier,
                reason_codes: [m.SubAckReasonCode.Granted_QoS_0],
              },
              new m.Writer(),
            ),
          );
          return releaseWrite.promise;
        }
      },
    });
    await using client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    const subPromise = client.subscribe({
      subscriptions: [{ topic: m.asTopicFilter("early/ack") }],
    });
    // Give read loop time to process SUBACK before write settles.
    await new Promise((r) => setTimeout(r, 10));
    releaseWrite.resolve(undefined);
    const subAck = await subPromise;
    assertEquals(subAck.reason_codes, [m.SubAckReasonCode.Granted_QoS_0]);

    // Write failure rejects subscribe cleanly without unhandled rejections.
    failNextSubscribe = true;
    await assertRejects(
      () =>
        client.subscribe({
          subscriptions: [{ topic: m.asTopicFilter("fail/write") }],
        }),
      Error,
      "subscribe write failed",
    );
    reader.releaseLock();
  });
});

describe("MQTT Client shutdown and timer cleanup", () => {
  test("close() clears pingTimer for client keepalive and server_keep_alive", async () => {
    vi.useFakeTimers();

    for (const [label, connectPacket, autoConnAck] of [
      [
        "client keepalive",
        { keepalive: 30 as m.Seconds },
        {} as m.MakeSerializePacketType<m.ConnAckPacket>,
      ],
      [
        "server_keep_alive override",
        { keepalive: 0 as m.Seconds },
        {
          properties: { server_keep_alive: 15 as m.Seconds },
        } as m.MakeSerializePacketType<m.ConnAckPacket>,
      ],
    ] as const) {
      const broker = installMockWebSocketStream({ autoConnAck });
      const client = new m.Client("ws://broker.invalid", connectPacket, {
        reconnectTime: null,
      });
      const stream = client.readable;
      const reader = stream.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
        label,
      );
      assert(
        vi.getTimerCount() > 0,
        `${label}: expected active pingTimer while connected`,
      );

      await client.close();
      assertEquals(
        vi.getTimerCount(),
        0,
        `${label}: timers leaked after close`,
      );
      assert(!client.isConnected);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.CloseLocally,
      );
      assert((await reader.read()).done);
      reader.releaseLock();

      const pingsBefore = broker.sent.filter(
        (p) => p.type === m.ControlPacketType.PingReq,
      ).length;
      await vi.advanceTimersByTimeAsync(120_000);
      assertEquals(
        broker.sent.filter((p) => p.type === m.ControlPacketType.PingReq)
          .length,
        pingsBefore,
        `${label}: pingTimer must not fire after close`,
      );
    }
  });

  test("close() clears ping response timeout timer while PINGREQ is in flight", async () => {
    vi.useFakeTimers();
    const broker = installMockWebSocketStream();
    const client = new m.Client(
      "ws://broker.invalid",
      { keepalive: 10 as m.Seconds },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );

    // Advance until PINGREQ is sent without answering PINGRESP -> single ping response timeout is active.
    await vi.advanceTimersByTimeAsync(10_000);
    assert(
      broker.sent.some((p) => p.type === m.ControlPacketType.PingReq),
      "expected PINGREQ to be sent",
    );
    assertEquals(
      vi.getTimerCount(),
      1,
      "expected single ping response timeout timer to be active",
    );

    await client.close();
    assertEquals(vi.getTimerCount(), 0);
    assert(!client.isConnected);
    assertEquals(
      (await reader.read()).value?.type,
      m.CustomPacketType.CloseLocally,
    );
    assert((await reader.read()).done);
    reader.releaseLock();

    await vi.advanceTimersByTimeAsync(60_000);
    assertEquals(vi.getTimerCount(), 0);
  });

  test("close() clears ping timers even when graceful DISCONNECT or transport close times out", async () => {
    vi.useFakeTimers();

    // 1. Transport close() never resolves -> deadline expires after 1s
    {
      const broker = installMockWebSocketStream({
        onWritableClose: () => new Promise(() => undefined),
      });
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 5 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      assert(vi.getTimerCount() > 0);

      const closePromise = client.close();
      await vi.advanceTimersByTimeAsync(1_100);
      await closePromise;

      assert(broker.closedWritable);
      assertEquals(vi.getTimerCount(), 0);
      assert(!client.isConnected);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.CloseLocally,
      );
      assert((await reader.read()).done);
      reader.releaseLock();
    }

    // 2. Writing DISCONNECT never resolves -> deadline expires after 1s
    {
      installMockWebSocketStream({
        onPacket(packet) {
          if (packet.type === m.ControlPacketType.Disconnect) {
            return new Promise(() => undefined);
          }
        },
      });
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 5 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      assert(vi.getTimerCount() > 0);

      const closePromise = client.close();
      await vi.advanceTimersByTimeAsync(1_100);
      await closePromise;

      assertEquals(vi.getTimerCount(), 0);
      assert(!client.isConnected);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.CloseLocally,
      );
      assert((await reader.read()).done);
      reader.releaseLock();
    }
  });

  test("close() during handshake or reconnect delay aborts immediately and leaves no timers", async () => {
    vi.useFakeTimers();

    // 1. Pending WebSocketStream.opened
    {
      let closed = false;
      vi.stubGlobal(
        "WebSocketStream",
        class {
          opened = new Promise(() => undefined);
          close() {
            closed = true;
          }
        },
      );
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 30 as m.Seconds },
        { reconnectTime: 60_000 as m.Milliseconds },
      );
      await client.close();
      assert(closed);
      assertEquals(vi.getTimerCount(), 0);
    }

    // 2. Opened transport waiting for CONNACK
    {
      const broker = installMockWebSocketStream({ autoConnAck: false });
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 30 as m.Seconds },
        { reconnectTime: 60_000 as m.Milliseconds },
      );
      await Promise.resolve();
      await Promise.resolve();
      await client.close();
      assert(broker.abortedWritable);
      assertEquals(vi.getTimerCount(), 0);
    }

    // 3. Waiting in reconnect delay
    {
      vi.stubGlobal(
        "WebSocketStream",
        class {
          opened = Promise.reject(new Error("connect failed"));
          close() {
            // no-op
          }
        },
      );
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 30 as m.Seconds },
        { reconnectTime: 60_000 as m.Milliseconds },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.FailedConnectionAttempt,
      );
      assert(
        vi.getTimerCount() > 0,
        "expected reconnect delay timer to be active",
      );

      await client.close();
      assertEquals(vi.getTimerCount(), 0);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.CloseLocally,
      );
      assert((await reader.read()).done);
      reader.releaseLock();
    }
  });

  test("close() clears pingTimer when readable is backpressured or cancelled", async () => {
    vi.useFakeTimers();

    // 1. Unread / backpressured readable stream
    {
      installMockWebSocketStream();
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 5 as m.Seconds },
        { reconnectTime: null },
      );
      await vi.advanceTimersByTimeAsync(10);
      assert(client.isConnected);
      assert(vi.getTimerCount() > 0);

      await client.close();
      assertEquals(vi.getTimerCount(), 0);
      assert(!client.isConnected);
    }

    // 2. Cancelled readable stream followed by explicit close()
    {
      installMockWebSocketStream();
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 5 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      await reader.cancel();
      // Cancelling the stream alone keeps the client connected; close() shuts it down.
      assert(client.isConnected);
      assert(vi.getTimerCount() > 0);

      await client.close();
      assertEquals(vi.getTimerCount(), 0);
      assert(!client.isConnected);
    }
  });

  test("asyncDispose, concurrent close(), and close() -> open() -> close() leave no timers", async () => {
    vi.useFakeTimers();
    installMockWebSocketStream();

    // 1. await using (Symbol.asyncDispose) on normal exit and on throw
    {
      await using client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 10 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      reader.releaseLock();
      assert(vi.getTimerCount() > 0);
    }
    assertEquals(vi.getTimerCount(), 0);

    await assertRejects(
      async () => {
        await using client = new m.Client(
          "ws://broker.invalid",
          { keepalive: 10 as m.Seconds },
          { reconnectTime: null },
        );
        for await (const packet of client.readable) {
          if (packet.type === m.ControlPacketType.ConnAck) {
            assert(vi.getTimerCount() > 0);
            throw new Error("boom");
          }
        }
      },
      Error,
      "boom",
    );
    assertEquals(vi.getTimerCount(), 0);

    // 2. Concurrent / repeated close() and re-open lifecycle
    const client = new m.Client(
      "ws://broker.invalid",
      { keepalive: 10 as m.Seconds },
      { reconnectTime: null },
    );
    let reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    reader.releaseLock();
    assert(vi.getTimerCount() > 0);

    await Promise.all([client.close(), client.close()]);
    await client.close();
    assertEquals(vi.getTimerCount(), 0);

    // Re-open creates a fresh pingTimer, and closing again cleans it up completely.
    client.open();
    reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    reader.releaseLock();
    assert(vi.getTimerCount() > 0);

    await client.close();
    assertEquals(vi.getTimerCount(), 0);
  });

  test("server-initiated disconnect and ping timeout clean up all timers without close()", async () => {
    vi.useFakeTimers();

    // 1. Broker closes transport with reconnectTime: null
    {
      const broker = installMockWebSocketStream();
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 10 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      assert(vi.getTimerCount() > 0);

      broker.closeReadable();
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      assert((await reader.read()).done);
      reader.releaseLock();
      assertEquals(vi.getTimerCount(), 0);
    }

    // 2. Permanent server DISCONNECT with reconnectTime enabled
    {
      const broker = installMockWebSocketStream();
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 10 as m.Seconds },
        { reconnectTime: 1_000 as m.Milliseconds },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      assert(vi.getTimerCount() > 0);

      broker.send(
        m.serializeDisconnectPacket(
          { reason_code: m.DisconnectReasonCode.Session_taken_over },
          new m.Writer(),
        ),
      );
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.Disconnect,
      );
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionRefused,
      );
      assert((await reader.read()).done);
      reader.releaseLock();
      assertEquals(vi.getTimerCount(), 0);
    }

    // 3. Ping timeout with reconnectTime: null
    {
      installMockWebSocketStream();
      const client = new m.Client(
        "ws://broker.invalid",
        { keepalive: 5 as m.Seconds },
        { reconnectTime: null },
      );
      const reader = client.readable.getReader();
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      await vi.advanceTimersByTimeAsync(11_000);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.PingFailed,
      );
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      assert((await reader.read()).done);
      reader.releaseLock();
      assertEquals(vi.getTimerCount(), 0);
    }
  });

  test("real timers do not remain active in Node.js after close() with keepalive > 0", async () => {
    const countTimeouts = () =>
      process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

    installMockWebSocketStream();
    const baseline = countTimeouts();

    const client = new m.Client(
      "ws://broker.invalid",
      { keepalive: 30 as m.Seconds },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    assert(
      countTimeouts() > baseline,
      "expected real pingTimer Timeout handle while connected",
    );

    reader.releaseLock();
    await client.close();
    assertEquals(
      countTimeouts(),
      baseline,
      "expected no leaked Timeout handles after close()",
    );
  });
});

describe("Mosquitto helper", () => {
  test("stop() fails fast on spawn error without waiting 2s, clears child, and cleans up temp dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-zeug-nonexec-"));
    const nonExec = join(dir, "not-executable");
    writeFileSync(nonExec, "not a binary", { mode: 0o600 });
    const prevEnv = process.env.MQTT_TEST_MOSQUITTO;
    process.env.MQTT_TEST_MOSQUITTO = nonExec;
    try {
      const mosq = new Mosquitto(0, "127.0.0.1");
      mosq.start();
      const startTime = Date.now();
      await assertRejects(() => mosq.stop(), Error);
      const elapsed = Date.now() - startTime;
      assert(
        elapsed < 1_000,
        `expected stop() to settle immediately on spawn error, took ${elapsed}ms`,
      );
      // #child was cleared on error, so starting again recreates tempDir and retries cleanly.
      mosq.start();
      await assertRejects(() => mosq.stop(), Error);
    } finally {
      if (prevEnv === undefined) delete process.env.MQTT_TEST_MOSQUITTO;
      else process.env.MQTT_TEST_MOSQUITTO = prevEnv;
      rmSync(dir, { recursive: true, force: true });
    }
    assert(!existsSync(dir));
  });
});
