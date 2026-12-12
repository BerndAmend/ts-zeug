/**
 * MQTT 5.0 client implementation.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import { abortable, deadline, delay } from "../helper/mod.ts";
import { WebSocketSink, WebSocketSource } from "../helper/websocket.ts";
import {
  type AllPacket,
  type AuthPacket,
  AuthReasonCode,
  type ConnAckPacket,
  type ConnectPacket,
  ConnectReasonCode,
  ControlPacketType,
  type DisconnectPacket,
  DisconnectReasonCode,
  type Milliseconds,
  type PacketIdentifier,
  type PublishPacket,
  QoS,
  type SubAckPacket,
  SubAckReasonCode,
  type SubscribePacket,
  type Topic,
  type UnsubAckPacket,
  type UnsubscribePacket,
} from "./packets.ts";

import {
  type MakeSerializePacketType,
  PingReqMessage,
  serializeAuthPacket,
  serializeConnectPacket,
  serializeDisconnectPacket,
  serializePublishPacket,
  serializeSubscribePacket,
  serializeUnsubscribePacket,
  Writer,
} from "./serialize.ts";

import {
  PublishDeserializeOptions,
  type TopicAliasResolver,
} from "./deserialize.ts";

import { DeserializeStream, MqttProtocolError } from "./DeserializeStream.ts";
import {
  ClientSource,
  type CustomPackets,
  CustomPacketType,
} from "./ClientSource.ts";

/**
 * Configuration properties for the MQTT Client.
 */
export type ClientProperties = {
  /**
   * Time in milliseconds to wait before reconnecting after a failed connection
   * attempt or a lost connection.
   *
   * - a positive number waits that long before reconnecting,
   * - `0` reconnects immediately,
   * - `null` disables automatic reconnection. The initial connection is still
   *   attempted, but the client stops after a failure or a lost connection
   *   instead of retrying. Call `open()` again once the readable stream has
   *   ended (or create a new client) to connect manually later.
   *
   * Omit the property to use {@link DefaultClientProperties.reconnectTime}.
   */
  reconnectTime?: Milliseconds | null;
  /** Timeout in milliseconds for the CONNECT/CONNACK handshake. */
  connectTimeout?: Milliseconds;
  /** How to deserialize PUBLISH packet payloads. */
  publishDeserializeOptions?: PublishDeserializeOptions;
};

/**
 * Default values for {@link ClientProperties}. `reconnectTime` is never `null`
 * here, so the default keeps automatic reconnection enabled.
 */
export const DefaultClientProperties: Required<ClientProperties> & {
  reconnectTime: Milliseconds;
} = {
  reconnectTime: 1_000 as Milliseconds,
  connectTimeout: 10_000 as Milliseconds,
  publishDeserializeOptions: PublishDeserializeOptions.PayloadFormatIndicator,
};

/**
 * Logs an MQTT packet to the console with color-coded output.
 * @param packet - The packet to log
 */
export function logPacket(packet: AllPacket | CustomPackets) {
  switch (packet.type) {
    case ControlPacketType.Disconnect: {
      console.error(
        `%c${ControlPacketType[packet.type]}`,
        "color: red",
        DisconnectReasonCode[
          packet.reason_code ?? DisconnectReasonCode.Normal_disconnection
        ],
        packet,
      );
      break;
    }
    case CustomPacketType.ConnectionClosed:
    case CustomPacketType.CloseLocally:
    case CustomPacketType.PingFailed:
      console.error(`%c${CustomPacketType[packet.type]}`, "color: red");
      break;
    case CustomPacketType.Error:
    case CustomPacketType.FailedConnectionAttempt:
    case CustomPacketType.ConnectionRefused:
      console.error(
        `%c${CustomPacketType[packet.type]}`,
        "color: red",
        packet.msg,
      );
      break;
    default:
      console.log(ControlPacketType[packet.type], packet);
  }
}

/**
 * Prints a read result from a readable stream.
 * @param msg - The read result
 */
export function printPacket(
  msg:
    | { done: false; value: AllPacket | CustomPackets }
    | {
        done: true;
      },
) {
  if (msg.done) {
    console.log("Done");
    return;
  }
  logPacket(msg.value);
}

/**
 * Low-level MQTT connection with readable and writable streams.
 */
export type LowLevelConnection = {
  /** Stream of deserialized MQTT packets. */
  readable: ReadableStream<AllPacket>;
  /** Stream for sending raw bytes. */
  writable: WritableStream<string | ArrayBufferView | ArrayBufferLike | Blob>;
};

const SUPPORTED_PROTOCOLS = new Set([
  "ws:",
  "wss:",
  "tcp:",
  "mqtt:",
  "tls:",
  "mqtts:",
  "unix:",
]);

function parseAddress(address: URL | string): URL {
  const url = typeof address === "string" ? new URL(address) : address;
  if (!SUPPORTED_PROTOCOLS.has(url.protocol)) {
    throw new Error(`Unsupported protocol ${url.protocol}`);
  }
  return url;
}

function connectWebSocketFallback(
  url: string,
  ts: TransformStream<Uint8Array<ArrayBuffer>, AllPacket>,
  signal?: AbortSignal,
): Promise<LowLevelConnection> {
  return new Promise<LowLevelConnection>((resolve, reject) => {
    try {
      signal?.throwIfAborted();
    } catch (error: unknown) {
      reject(
        Error.isError(error)
          ? error
          : new DOMException("WebSocket opening was aborted", "AbortError"),
      );
      return;
    }

    const ws = new WebSocket(url, "mqtt");
    ws.binaryType = "arraybuffer";
    let settled = false;

    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error, closeSocket = true) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (closeSocket) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      reject(error);
    };

    const onOpen = () => {
      if (settled) return;
      if (ws.protocol !== "mqtt") {
        fail(
          new Error(
            `WebSocket server did not select the 'mqtt' subprotocol (got '${ws.protocol}')`,
          ),
        );
        return;
      }
      settled = true;
      cleanup();
      resolve({
        readable: new ReadableStream(new WebSocketSource(ws)).pipeThrough(ts),
        writable: new WritableStream(new WebSocketSink(ws)),
      });
    };

    const onError = () => {
      fail(new Error("The WebSocket errored!"));
    };

    const onClose = () => {
      fail(new Error("The connection was closed!"), false);
    };

    const onAbort = () => {
      const reason: unknown = signal?.reason;
      fail(
        Error.isError(reason)
          ? reason
          : new DOMException("WebSocket opening was aborted", "AbortError"),
      );
    };

    if (ws.readyState === WebSocket.OPEN) {
      onOpen();
      return;
    }
    if (
      ws.readyState === WebSocket.CLOSING ||
      ws.readyState === WebSocket.CLOSED
    ) {
      onClose();
      return;
    }

    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * You may also want to have a look at the Client
 */
export async function connectLowLevel(
  address: URL | string,
  options?: {
    publishDeserializeOptions?: PublishDeserializeOptions;
    resolveTopicAlias?: TopicAliasResolver;
    maximumPacketSize?: number;
    signal?: AbortSignal;
  },
): Promise<LowLevelConnection> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const url = parseAddress(address);
  const ts = new TransformStream<Uint8Array<ArrayBuffer>, AllPacket>(
    new DeserializeStream(options),
  );

  if (url.protocol === "ws:" || url.protocol === "wss:") {
    const WebSocketStreamCtor = (
      globalThis as unknown as {
        WebSocketStream?: new (
          url: string,
          options?: { protocols?: string[]; signal?: AbortSignal },
        ) => {
          closed?: Promise<unknown>;
          close?(): void;
          opened: Promise<{
            protocol?: string;
            readable: ReadableStream<Uint8Array | string>;
            writable: WritableStream<Uint8Array | string>;
          }>;
        };
      }
    ).WebSocketStream;
    if (typeof WebSocketStreamCtor === "undefined") {
      return await connectWebSocketFallback(url.toString(), ts, signal);
    }
    const wss = new WebSocketStreamCtor(url.toString(), {
      protocols: ["mqtt"],
      signal,
    });
    void wss.closed?.catch(() => undefined);
    const conn = await (
      signal ? abortable(wss.opened, signal) : wss.opened
    ).catch((error: unknown) => {
      wss.close?.();
      throw error;
    });
    if (conn.protocol !== "mqtt") {
      wss.close?.();
      throw new Error(
        `WebSocket server did not select the 'mqtt' subprotocol (got '${conn.protocol ?? ""}')`,
      );
    }
    return {
      readable: (conn.readable as ReadableStream<Uint8Array>).pipeThrough(ts),
      writable: conn.writable,
    };
  }
  if (url.protocol === "tcp:" || url.protocol === "mqtt:") {
    const port = url.port === "" ? 1883 : Number.parseInt(url.port);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // Imported via `#socket` so browser bundles resolve to the browser stub.
    const { connectTcp } = await import("../helper/socket.ts");
    const conn = await connectTcp(host, port, signal);
    return {
      readable: conn.readable.pipeThrough(ts),
      writable: conn.writable,
    };
  }
  if (url.protocol === "tls:" || url.protocol === "mqtts:") {
    const port = url.port === "" ? 8883 : Number.parseInt(url.port);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const { connectTls } = await import("../helper/socket.ts");
    const conn = await connectTls(host, port, signal);
    return {
      readable: conn.readable.pipeThrough(ts),
      writable: conn.writable,
    };
  }
  if (url.protocol === "unix:") {
    const { connectUnix } = await import("../helper/socket.ts");
    const conn = await connectUnix(url.pathname, signal);
    return {
      readable: conn.readable.pipeThrough(ts),
      writable: conn.writable,
    };
  }

  throw new Error(`Unsupported protocol ${url.protocol}`);
}

const MAX_WRITE_BATCH_BYTES = 256 * 1024;
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;

type WriteBatch = PromiseWithResolvers<undefined> & {
  packets: Uint8Array[];
  byteLength: number;
};

/** Batches packet writes on one transport. A batch never survives reconnect. */
class PacketWriter {
  #pending?: WriteBatch;
  #active?: WriteBatch;
  #failure?: Error;
  #finalWrite?: Promise<void>;
  #closing?: Promise<void>;
  #closedCleanly = false;
  #aborted = false;

  constructor(
    private readonly transport: WritableStreamDefaultWriter,
    private readonly onError: (error: Error) => void,
  ) {}

  get canWrite(): boolean {
    return (
      this.#failure === undefined &&
      this.#finalWrite === undefined &&
      this.#closing === undefined
    );
  }

  /** Queues the final packet after existing writes and seals the queue. */
  finish(bytes: Uint8Array): Promise<void> {
    if (!this.#finalWrite) {
      this.#finalWrite = this.write(bytes);
      void this.#finalWrite.catch(() => undefined);
    }
    return this.#finalWrite;
  }

  /** Flushes queued writes and closes the underlying transport gracefully. */
  close(): Promise<void> {
    if (this.#failure) return Promise.resolve();
    if (!this.#closing) {
      this.#closing = this.#closeTransport();
      void this.#closing.catch(() => undefined);
    }
    return this.#closing;
  }

  async #closeTransport(): Promise<void> {
    while (this.#active || this.#pending) {
      await (this.#active?.promise ?? this.#pending?.promise);
    }
    if (this.#failure || this.#aborted) return;
    await this.transport.close();
    this.#closedCleanly = true;
    this.#failure ??= new Error("The MQTT transport closed");
  }

  write(bytes: Uint8Array): Promise<void> {
    if (this.#failure) throw this.#failure;
    if (this.#finalWrite || this.#closing) {
      throw new Error("The MQTT transport is closing");
    }
    let batch = this.#pending;
    if (batch) {
      if (batch.byteLength + bytes.byteLength > MAX_QUEUED_BYTES) {
        throw new Error("The outgoing MQTT write queue exceeded its limit");
      }
    } else {
      batch = {
        ...Promise.withResolvers<undefined>(),
        packets: [],
        byteLength: 0,
      };
      this.#pending = batch;
      if (!this.#active)
        queueMicrotask(() => {
          void this.#flush();
        });
    }
    batch.packets.push(bytes);
    batch.byteLength += bytes.byteLength;
    return batch.promise;
  }

  stop(error = new Error("The MQTT transport closed")): void {
    if (this.#aborted || this.#closedCleanly) return;
    this.#aborted = true;
    this.#failure ??= error;
    this.#pending?.reject(error);
    this.#pending = undefined;
    this.#active?.reject(error);
    void this.transport.abort(error).catch(() => undefined);
  }

  async #flush(): Promise<void> {
    while (this.#pending) {
      const batch = this.#pending;
      this.#pending = undefined;
      this.#active = batch;
      try {
        if (
          batch.packets.length === 1 ||
          batch.byteLength <= MAX_WRITE_BATCH_BYTES
        ) {
          await this.#writeChunk(batch.packets, batch.byteLength);
        } else {
          let packets: Uint8Array[] = [];
          let size = 0;
          for (const packet of batch.packets) {
            if (size > 0 && size + packet.byteLength > MAX_WRITE_BATCH_BYTES) {
              await this.#writeChunk(packets, size);
              packets = [];
              size = 0;
            }
            packets.push(packet);
            size += packet.byteLength;
          }
          await this.#writeChunk(packets, size);
        }
        batch.resolve(undefined);
      } catch (error: unknown) {
        if (!this.#failure) {
          const failure = Error.isError(error)
            ? error
            : new Error("The MQTT write failed", { cause: error });
          this.stop(failure);
          this.onError(failure);
        }
      } finally {
        this.#active = undefined;
      }
    }
  }

  #writeChunk(packets: Uint8Array[], size: number): Promise<void> {
    if (this.#failure) throw this.#failure;
    const [first, second] = packets;
    if (!first) return Promise.resolve();
    if (!second) return this.transport.write(first);

    const combined = new Uint8Array(size);
    let offset = 0;
    for (const packet of packets) {
      combined.set(packet, offset);
      offset += packet.byteLength;
    }
    return this.transport.write(combined);
  }
}

type QoS0<T> = Omit<T, "qos"> & { qos?: QoS.At_most_once_delivery };

/** CONNECT settings for the QoS 0 client, including an optional QoS 0 Will. */
export type ClientConnectPacket = Omit<ConnectPacket, "type" | "will"> & {
  will?: QoS0<NonNullable<ConnectPacket["will"]>>;
};

type ClientPublishProperties = Omit<
  NonNullable<PublishPacket["properties"]>,
  "subscription_identifier"
> & { subscription_identifier?: never };

/** PUBLISH settings for the QoS 0 client. */
export type ClientPublishPacket = QoS0<
  Omit<
    MakeSerializePacketType<PublishPacket>,
    "packet_identifier" | "dup" | "properties"
  >
> & {
  packet_identifier?: never;
  dup?: false;
  properties?: ClientPublishProperties;
};

/** SUBSCRIBE settings for the QoS 0 client. */
export type ClientSubscribePacket = Omit<
  SubscribePacket,
  "type" | "packet_identifier" | "subscriptions"
> & { subscriptions: QoS0<SubscribePacket["subscriptions"][number]>[] };

const CLIENT_DISCONNECT_REASON_CODES = new Set<DisconnectReasonCode>([
  DisconnectReasonCode.Normal_disconnection,
  DisconnectReasonCode.Disconnect_with_Will_Message,
  DisconnectReasonCode.Unspecified_error,
  DisconnectReasonCode.Malformed_Packet,
  DisconnectReasonCode.Protocol_Error,
  DisconnectReasonCode.Implementation_specific_error,
  DisconnectReasonCode.Topic_Name_invalid,
  DisconnectReasonCode.Receive_Maximum_exceeded,
  DisconnectReasonCode.Topic_Alias_invalid,
  DisconnectReasonCode.Packet_too_large,
  DisconnectReasonCode.Message_rate_too_high,
  DisconnectReasonCode.Quota_exceeded,
  DisconnectReasonCode.Payload_format_invalid,
  DisconnectReasonCode.Retain_not_supported,
  DisconnectReasonCode.Maximum_connect_time,
  DisconnectReasonCode.Subscription_Identifiers_not_supported,
  DisconnectReasonCode.Wildcard_Subscriptions_not_supported,
]);

type NegotiatedConnectParams = {
  authenticationMethod?: string;
  topicAliasMaximum: number;
  cleanStart: boolean;
  sessionExpiryInterval: number;
  keepalive: number;
  maximumPacketSize?: number;
};

/**
 * Tracks outgoing topic aliases for one connection while keeping caller-chosen
 * explicit aliases isolated from automatic LRU topic aliasing.
 */
class OutgoingAliasState {
  #maximum = 0;
  #reserved = new Set<number>();
  // First entry is least recently used; never contains any alias in #reserved.
  #aliasToTopic = new Map<number, string>();
  #topicToAlias = new Map<string, number>();
  #nextAlias = 1;
  #lastAlias?: number;

  get maximum(): number {
    return this.#maximum;
  }

  reset(maximum: number): void {
    this.#maximum = maximum;
    this.#reserved.clear();
    this.#aliasToTopic.clear();
    this.#topicToAlias.clear();
    this.#nextAlias = 1;
    this.#lastAlias = undefined;
  }

  reserveExplicit(alias: number): void {
    this.#reserved.add(alias);
    const existingTopic = this.#aliasToTopic.get(alias);
    if (existingTopic !== undefined) {
      this.#aliasToTopic.delete(alias);
      this.#topicToAlias.delete(existingTopic);
      if (this.#lastAlias === alias) this.#lastAlias = undefined;
    }
  }

  previewPublish(
    topic: string,
  ): { topic?: ""; topic_alias: number } | undefined {
    if (this.#maximum === 0 || topic === "") return undefined;
    const existing = this.#topicToAlias.get(topic);
    if (existing !== undefined) return { topic: "", topic_alias: existing };
    if (this.#aliasToTopic.size + this.#reserved.size < this.#maximum) {
      while (
        this.#nextAlias <= this.#maximum &&
        (this.#reserved.has(this.#nextAlias) ||
          this.#aliasToTopic.has(this.#nextAlias))
      ) {
        this.#nextAlias++;
      }
      if (this.#nextAlias <= this.#maximum) {
        return { topic_alias: this.#nextAlias };
      }
    }
    const lruAlias = this.#aliasToTopic.keys().next().value;
    return lruAlias === undefined ? undefined : { topic_alias: lruAlias };
  }

  commitPublish(
    topic: string,
    preview: { topic?: ""; topic_alias: number },
  ): void {
    const alias = preview.topic_alias;
    if (preview.topic === "" && alias === this.#lastAlias) return;
    const previous = this.#aliasToTopic.get(alias);
    if (previous !== topic) {
      if (previous !== undefined) this.#topicToAlias.delete(previous);
      this.#topicToAlias.set(topic, alias);
    }
    this.#aliasToTopic.delete(alias);
    this.#aliasToTopic.set(alias, topic);
    this.#lastAlias = alias;
  }
}

function assertQoS0(qos?: QoS): void {
  if (qos !== undefined && qos !== QoS.At_most_once_delivery) {
    throw new Error("The MQTT client only supports QoS 0");
  }
}

/**
 * MQTT 5.0 client with QoS 0 delivery.
 *  - auto-reconnect, keeping the assigned client id
 *  - retry on transient CONNACK refusals, give up on permanent ones
 *  - send pings
 */
export class Client implements AsyncDisposable {
  #writer = new Writer();
  #writable?: PacketWriter;
  #closingWriter?: PacketWriter;
  #connectPacket: ClientConnectPacket;
  #negotiatedConnect?: NegotiatedConnectParams;
  #connectAck?: ConnAckPacket;
  #messageHandlerPromise?: Promise<void>;
  #closing?: Promise<void>;
  #reconnectAbort = new AbortController();
  #source = new ClientSource();
  #readable = new ReadableStream<AllPacket | CustomPackets>(this.#source);
  #outgoingAliases = new OutgoingAliasState();
  #incomingAliasToTopic = new Map<number, Topic>();
  #nextPacketIdentifier = 1;
  #freePacketIdentifiers: PacketIdentifier[] = [];
  #pendingReplies = new Map<
    number,
    PromiseWithResolvers<AllPacket> & {
      expected: ControlPacketType.SubAck | ControlPacketType.UnsubAck;
      count: number;
    }
  >();

  #enqueue(packet: AllPacket | CustomPackets): void {
    if (this.#closing !== undefined) return;
    this.#source.enqueue(packet);
  }

  #shouldContinueReading(signal: AbortSignal): boolean {
    return !signal.aborted && this.#closing === undefined;
  }

  #allocatePacketIdentifier(): PacketIdentifier {
    const free = this.#freePacketIdentifiers.pop();
    if (free !== undefined) return free;
    for (let count = 0; count < 65535; count++) {
      const id = this.#nextPacketIdentifier;
      this.#nextPacketIdentifier = (id % 65535) + 1;
      if (!this.#pendingReplies.has(id)) return id as PacketIdentifier;
    }
    throw new Error("Too many pending replies, max is 65535");
  }

  #clearPendingReplies() {
    for (const reply of this.#pendingReplies.values()) {
      reply.reject(new Error("Connection closed before the acknowledgement"));
    }
    this.#pendingReplies.clear();
    this.#freePacketIdentifiers.length = 0;
    this.#nextPacketIdentifier = 1;
  }

  async #request(
    expected: ControlPacketType.SubAck | ControlPacketType.UnsubAck,
    count: number,
    write: (id: PacketIdentifier) => Promise<void>,
  ): Promise<AllPacket> {
    const id = this.#allocatePacketIdentifier();
    const pending = {
      ...Promise.withResolvers<AllPacket>(),
      expected,
      count,
    };
    // The corresponding write might fail synchronously.
    void pending.promise.catch(() => undefined);
    this.#pendingReplies.set(id, pending);
    try {
      const [, reply] = await Promise.all([write(id), pending.promise]);
      return reply;
    } finally {
      if (this.#pendingReplies.get(id) === pending) {
        this.#pendingReplies.delete(id);
        this.#freePacketIdentifiers.push(id);
      }
    }
  }

  /**
   * Creates a new MQTT Client that connects to the given address.
   * The connection is established automatically.
   * If the connection fails, it will retry to connect after the reconnectTime.
   * Set `reconnectTime` to `null` to disable automatic reconnection entirely.
   * A CONNACK with a permanent refusal reason (bad credentials, banned, ...)
   * stops the automatic reconnect and is reported as
   * {@link CustomPacketType.ConnectionRefused}.
   * If the connection was closed with close(), you have to call open() to re-open the connection.
   * Supported protocols:
   *   TCP: mqtt://hostname[:port], tcp://hostname[:port]
   *   TLS: mqtts://hostname[:port], tls://hostname[:port]
   *   WebSocket: ws://hostname[:port], any valid url e.g. ws://server/some/endpoint
   *   WebSockets over SSL/TLS: wss://hostname[:port], any valid url e.g. wss://server/some/endpoint
   *   Unix Domain Socket: unix:///tmp/mosquitto.sock
   * @param address the address of the MQTT server to connect to, e.g. "mqtt://localhost" or "ws://localhost/mqtt"
   * @param connectPacket the connect packet that is sent to the MQTT server. An Empty object is used if not provided.
   * @param properties Values that are not set are set to DefaultClientProperties.
   */
  constructor(
    public readonly address: URL | string,
    connectPacket?: ClientConnectPacket,
    public readonly properties?: ClientProperties,
  ) {
    assertQoS0(connectPacket?.will?.qos);
    this.#connectPacket = {
      ...connectPacket,
      properties: { topic_alias_maximum: 65535, ...connectPacket?.properties },
    };
    this.open();
  }

  /**
   * The connect packet that is sent to the MQTT server.
   */
  get connectPacket(): ClientConnectPacket {
    return this.#connectPacket;
  }

  /** Disposes the client by closing the connection. */
  async [Symbol.asyncDispose]() {
    await this.close();
  }

  /**
   * Warning: even if this function returns true, a publish call
   * may fail if the connection was closed in the meantime.
   * @returns if the client is connected to a MQTT Server
   */
  get isConnected(): boolean {
    return (
      this.#connectAck !== undefined &&
      this.#closing === undefined &&
      this.#writable?.canWrite === true
    );
  }

  /**
   * A readable stream that emits all packets received from the MQTT server.
   * It also emits CustomPackets, which are used to signal errors or connection issues.
   * The readable stream is closed if the connection was closed locally.
   * You need to consume this stream!
   */
  get readable(): ReadableStream<AllPacket | CustomPackets> {
    return this.#readable;
  }

  /**
   * This function is called automatically in the constructor and is only
   * required if the connection was closed with close() or if the client gave up
   * after a permanent CONNACK refusal. It can also be called directly once the
   * {@link Client.readable} stream has ended (after `ConnectionRefused` or
   * `ConnectionClosed`).
   */
  open() {
    if (this.#messageHandlerPromise) {
      throw new Error("open was already called");
    }
    this.#reconnectAbort = new AbortController();
    this.#messageHandlerPromise = this.#handleMessages(
      this.#reconnectAbort.signal,
    ).finally(() => {
      this.#resetConnectionState();
    });
  }

  #validateClientDisconnectPacket(
    packet: MakeSerializePacketType<DisconnectPacket>,
  ): void {
    const reason =
      packet.reason_code ?? DisconnectReasonCode.Normal_disconnection;
    if (!CLIENT_DISCONNECT_REASON_CODES.has(reason)) {
      throw new Error(
        `Disconnect reason code ${reason} is not permitted for a client`,
      );
    }
    if (packet.properties?.server_reference !== undefined) {
      throw new Error(
        "server_reference is not permitted in a client DISCONNECT packet",
      );
    }
    const disconnectExpiry = packet.properties?.session_expiry_interval;
    const connectExpiry =
      this.#negotiatedConnect?.sessionExpiryInterval ??
      this.#connectPacket.properties?.session_expiry_interval ??
      0;
    if (
      disconnectExpiry !== undefined &&
      disconnectExpiry !== 0 &&
      connectExpiry === 0
    ) {
      throw new Error(
        "Cannot set a non-zero session_expiry_interval in DISCONNECT when CONNECT session_expiry_interval was 0",
      );
    }
  }

  /**
   * Closes the connection to the MQTT server.
   * If the connection was closed successfully, the readable stream is closed.
   * @param disconnectPacket optional disconnect packet to send to the server
   * @returns when the connection was closed
   */
  async close(disconnectPacket?: MakeSerializePacketType<DisconnectPacket>) {
    const handler = this.#messageHandlerPromise;
    if (!handler) return;
    if (!this.#closing) {
      let serializedDisconnect: Uint8Array | undefined;
      if (disconnectPacket !== undefined) {
        this.#validateClientDisconnectPacket(disconnectPacket);
        serializedDisconnect = serializeDisconnectPacket(
          disconnectPacket,
          this.#writer,
        );
      } else if (this.#writable && this.#connectAck) {
        serializedDisconnect = serializeDisconnectPacket({}, this.#writer);
      }
      this.#closing = this.#disconnect(handler, serializedDisconnect);
    }
    await this.#closing;
  }

  async #disconnect(
    handler: Promise<void>,
    serializedDisconnect?: Uint8Array,
  ): Promise<void> {
    this.#source.enqueue({ type: CustomPacketType.CloseLocally });
    const writer = this.#writable;
    const shouldCloseGracefully =
      writer !== undefined &&
      this.#connectAck !== undefined &&
      serializedDisconnect !== undefined;
    if (shouldCloseGracefully) {
      this.#closingWriter = writer;
    }
    let closedGracefully = false;
    try {
      if (shouldCloseGracefully) {
        await deadline(writer.finish(serializedDisconnect), 1000);
        await deadline(writer.close(), 1000);
        closedGracefully = true;
      }
    } catch {
      // The transport can close or time out while sending DISCONNECT.
    } finally {
      if (!closedGracefully) {
        writer?.stop();
      }
      this.#reconnectAbort.abort();
    }
    await handler;
  }

  #resetConnectionState() {
    this.#source.close();
    this.#source = new ClientSource();
    this.#readable = new ReadableStream<AllPacket | CustomPackets>(
      this.#source,
    );
    this.#messageHandlerPromise = undefined;
    this.#closing = undefined;
    this.#closingWriter = undefined;
  }

  /**
   * Determines whether a CONNACK reason code is a *permanent* refusal.
   *
   * A permanent refusal means the server rejected the connection because of
   * something that does not change by simply trying again: bad credentials, a
   * banned client, an invalid client id, an unsupported protocol version, a
   * malformed/protocol-violating CONNECT packet or an oversized CONNECT packet.
   * Retrying the identical CONNECT packet would be futile, so the client stops
   * reconnecting and emits {@link CustomPacketType.ConnectionRefused} instead.
   *
   * Every other reason code is treated as *transient* (for example
   * `Server_busy`, `Server_unavailable`, `Quota_exceeded` or
   * `Connection_rate_exceeded`). The client waits for the configured
   * {@link ClientProperties.reconnectTime} and retries until the server accepts
   * the connection or returns a permanent reason.
   *
   * @param code the CONNACK reason code, if any
   * @returns true if reconnecting with the same CONNECT packet is futile
   */
  #isPermanentConnectionRefusal(code?: ConnectReasonCode): boolean {
    if (code === undefined) {
      return false;
    }
    switch (code) {
      case ConnectReasonCode.Malformed_Packet:
      case ConnectReasonCode.Protocol_Error:
      case ConnectReasonCode.Unsupported_Protocol_Version:
      case ConnectReasonCode.Client_Identifier_not_valid:
      case ConnectReasonCode.Bad_User_Name_or_Password:
      case ConnectReasonCode.Not_authorized:
      case ConnectReasonCode.Banned:
      case ConnectReasonCode.Bad_authentication_method:
      case ConnectReasonCode.Topic_Name_invalid:
      case ConnectReasonCode.Packet_too_large:
      case ConnectReasonCode.Payload_format_invalid:
      case ConnectReasonCode.Retain_not_supported:
      case ConnectReasonCode.QoS_not_supported:
      case ConnectReasonCode.Server_moved:
        return true;
      default:
        return false;
    }
  }

  #isPermanentDisconnectReason(code?: DisconnectReasonCode): boolean {
    switch (code) {
      case DisconnectReasonCode.Not_authorized:
      case DisconnectReasonCode.Session_taken_over:
      case DisconnectReasonCode.Administrative_action:
      case DisconnectReasonCode.Use_another_server:
      case DisconnectReasonCode.Server_moved:
        return true;
      default:
        return false;
    }
  }

  /**
   * Decides whether the client should reconnect and waits for the configured
   * delay. The wait is aborted when {@link Client.close} is called.
   *
   * @returns true if another connection attempt should be made, false if
   * automatic reconnection is disabled (`reconnectTime: null`) or the client is
   * being closed.
   */
  async #waitBeforeReconnect(signal: AbortSignal): Promise<boolean> {
    const time = this.properties?.reconnectTime;
    if (signal.aborted || this.#closing || time === null) return false;
    try {
      await delay(time ?? DefaultClientProperties.reconnectTime, { signal });
    } catch {
      return false;
    }
    return !signal.aborted;
  }

  async #handleMessages(signal: AbortSignal) {
    do {
      let parsedAddress: URL;
      let handshakeTimeout: AbortSignal;
      let connectBytes: Uint8Array;
      let negotiated: NegotiatedConnectParams;
      try {
        parsedAddress = parseAddress(this.address);
        const connectTimeout =
          this.properties?.connectTimeout ??
          DefaultClientProperties.connectTimeout;
        if (!Number.isFinite(connectTimeout) || connectTimeout < 0) {
          throw new RangeError(
            `Invalid connectTimeout: ${connectTimeout}, must be a non-negative finite number`,
          );
        }
        handshakeTimeout = AbortSignal.timeout(connectTimeout);
        assertQoS0(this.#connectPacket.will?.qos);
        this.#writer.maximumPacketSize = undefined;
        connectBytes = serializeConnectPacket(
          this.#connectPacket,
          this.#writer,
        );
        negotiated = {
          authenticationMethod:
            this.#connectPacket.properties?.authentication_method,
          topicAliasMaximum:
            this.#connectPacket.properties?.topic_alias_maximum ?? 0,
          cleanStart: this.#connectPacket.clean_start ?? true,
          sessionExpiryInterval:
            this.#connectPacket.properties?.session_expiry_interval ?? 0,
          keepalive: this.#connectPacket.keepalive ?? 0,
          maximumPacketSize:
            this.#connectPacket.properties?.maximum_packet_size,
        };
      } catch (error: unknown) {
        if (!signal.aborted && !this.#closing) {
          this.#enqueue({
            type: CustomPacketType.FailedConnectionAttempt,
            msg: Error.isError(error)
              ? error
              : new Error("Invalid MQTT client configuration", {
                  cause: error,
                }),
          });
        }
        return;
      }

      const attempt = new AbortController();
      const attemptSignal = AbortSignal.any([signal, attempt.signal]);
      let reader: ReadableStreamDefaultReader<AllPacket> | undefined;
      let writer: PacketWriter | undefined;
      let pingTimer: ReturnType<typeof setInterval> | undefined;
      let pingResponseTimer: ReturnType<typeof setTimeout> | undefined;
      let receivedSuccessConnAck = false;
      let permanentDisconnect: DisconnectPacket | undefined;
      try {
        const handshake = AbortSignal.any([attemptSignal, handshakeTimeout]);
        const connection = await connectLowLevel(parsedAddress, {
          publishDeserializeOptions: this.properties?.publishDeserializeOptions,
          maximumPacketSize: negotiated.maximumPacketSize,
          signal: handshake,
        });
        reader = connection.readable.getReader();
        writer = new PacketWriter(connection.writable.getWriter(), (error) => {
          if (this.#connectAck && !this.#closing && !attemptSignal.aborted) {
            this.#enqueue({ type: CustomPacketType.Error, msg: error });
            attempt.abort(error);
          }
        });
        this.#negotiatedConnect = negotiated;
        await abortable(writer.write(connectBytes), handshake);
        this.#writable = writer;
        const ack = await this.#readConnAck(reader, handshake, negotiated);
        if (ack.connect_reason_code !== ConnectReasonCode.Success) {
          const permanent = this.#isPermanentConnectionRefusal(
            ack.connect_reason_code,
          );
          this.#enqueue(ack);
          this.#enqueue({
            type: permanent
              ? CustomPacketType.ConnectionRefused
              : CustomPacketType.FailedConnectionAttempt,
            msg:
              ack.properties?.reason_string ??
              `ConnAck ${ConnectReasonCode[ack.connect_reason_code ?? ConnectReasonCode.Unspecified_error]}`,
          });
          if (permanent) return;
          continue;
        }

        receivedSuccessConnAck = true;
        if (ack.session_present && negotiated.cleanStart) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "CONNACK session_present must be false when CONNECT clean_start is true",
          );
        }

        if (
          !this.#connectPacket.client_id &&
          ack.properties?.assigned_client_id
        ) {
          this.#connectPacket.client_id = ack.properties.assigned_client_id;
        }
        this.#writer.maximumPacketSize = ack.properties?.maximum_packet_size;
        this.#outgoingAliases.reset(ack.properties?.topic_alias_maximum ?? 0);
        this.#incomingAliasToTopic.clear();
        this.#connectAck = ack;
        this.#enqueue(ack);

        const keepalive =
          ack.properties?.server_keep_alive ?? negotiated.keepalive;
        let awaitingPing = false;
        if (keepalive > 0) {
          const pingWriter = writer;
          const pingTimeoutMs = Math.min(keepalive * 1000, 15_000);
          const failPing = () => {
            if (attemptSignal.aborted || this.#closing || !awaitingPing) return;
            clearInterval(pingTimer);
            clearTimeout(pingResponseTimer);
            this.#enqueue({ type: CustomPacketType.PingFailed });
            attempt.abort();
          };
          pingTimer = setInterval(
            () => {
              if (
                !pingWriter.canWrite ||
                attemptSignal.aborted ||
                this.#closing
              ) {
                return;
              }
              if (awaitingPing) {
                failPing();
                return;
              }
              awaitingPing = true;
              clearTimeout(pingResponseTimer);
              pingResponseTimer = setTimeout(failPing, pingTimeoutMs);
              void Promise.resolve()
                .then(() =>
                  pingWriter.canWrite
                    ? pingWriter.write(PingReqMessage)
                    : undefined,
                )
                .catch((error: unknown) => {
                  if (!attemptSignal.aborted && !this.#closing) {
                    clearInterval(pingTimer);
                    clearTimeout(pingResponseTimer);
                    this.#enqueue({
                      type: CustomPacketType.Error,
                      msg: Error.isError(error)
                        ? error
                        : new Error("Failed to send PINGREQ", { cause: error }),
                    });
                    attempt.abort(error);
                  }
                });
            },
            Math.max(100, keepalive * 1000 - 100),
          );
        }
        while (this.#shouldContinueReading(attemptSignal)) {
          await this.#source.waitForReady(attemptSignal);
          if (!this.#shouldContinueReading(attemptSignal)) break;
          const result = await abortable(reader.read(), attemptSignal);
          if (result.done) break;
          if (result.value.type === ControlPacketType.PingResp) {
            awaitingPing = false;
            clearTimeout(pingResponseTimer);
            pingResponseTimer = undefined;
          } else {
            const disconnect = this.#dispatch(result.value, negotiated);
            if (disconnect !== undefined) {
              if (this.#isPermanentDisconnectReason(disconnect.reason_code)) {
                permanentDisconnect = disconnect;
              }
              break;
            }
          }
        }
      } catch (error: unknown) {
        if (!attemptSignal.aborted && !this.#closing) {
          clearInterval(pingTimer);
          clearTimeout(pingResponseTimer);
          let finalWrite: Promise<void> | undefined;
          if (
            error instanceof MqttProtocolError &&
            receivedSuccessConnAck &&
            writer
          ) {
            try {
              finalWrite = writer.finish(
                serializeDisconnectPacket(
                  { reason_code: error.reason },
                  this.#writer,
                ),
              );
            } catch {
              // The packet size limit or a failed transport can prevent sending DISCONNECT.
            }
          }
          if (!finalWrite) this.#writable = undefined;
          const msg = Error.isError(error)
            ? error
            : new Error("The MQTT connection failed", { cause: error });
          this.#enqueue({
            type: this.#connectAck
              ? CustomPacketType.Error
              : CustomPacketType.FailedConnectionAttempt,
            msg,
          });
          if (finalWrite) {
            await deadline(finalWrite, 1000, { signal }).catch(() => undefined);
          }
        }
      } finally {
        clearInterval(pingTimer);
        clearTimeout(pingResponseTimer);
        const connected = this.#connectAck !== undefined;
        this.#connectAck = undefined;
        this.#negotiatedConnect = undefined;
        this.#writable = undefined;
        this.#clearPendingReplies();
        void reader?.cancel().catch(() => undefined);
        if (writer && writer !== this.#closingWriter) {
          writer.stop();
        }
        if (connected && !signal.aborted && !this.#closing) {
          if (permanentDisconnect) {
            this.#enqueue({
              type: CustomPacketType.ConnectionRefused,
              msg:
                permanentDisconnect.properties?.reason_string ??
                `Disconnect ${DisconnectReasonCode[permanentDisconnect.reason_code ?? DisconnectReasonCode.Normal_disconnection]}`,
            });
          } else {
            this.#enqueue({ type: CustomPacketType.ConnectionClosed });
          }
        }
      }
      if (permanentDisconnect) return;
    } while (await this.#waitBeforeReconnect(signal));
  }

  async #readConnAck(
    reader: ReadableStreamDefaultReader<AllPacket>,
    signal: AbortSignal,
    negotiated: NegotiatedConnectParams,
  ): Promise<ConnAckPacket> {
    while (true) {
      const result = await abortable(reader.read(), signal);
      if (result.done) throw new Error("No ConnAck");
      if (result.value.type === ControlPacketType.ConnAck) return result.value;
      if (result.value.type !== ControlPacketType.Auth) {
        throw new MqttProtocolError(
          DisconnectReasonCode.Protocol_Error,
          "Expected CONNACK or an enhanced authentication packet",
        );
      }
      if (
        !negotiated.authenticationMethod ||
        result.value.reason_code !== AuthReasonCode.Continue_authentication ||
        result.value.properties?.authentication_method !==
          negotiated.authenticationMethod
      ) {
        throw new MqttProtocolError(
          DisconnectReasonCode.Protocol_Error,
          "Invalid AUTH packet received before CONNACK",
        );
      }
      this.#enqueue(result.value);
    }
  }

  #dispatch(
    packet: AllPacket,
    negotiated: NegotiatedConnectParams,
  ): DisconnectPacket | undefined {
    switch (packet.type) {
      case ControlPacketType.Publish: {
        if (
          (packet.qos ?? QoS.At_most_once_delivery) !==
          QoS.At_most_once_delivery
        ) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "The MQTT client only supports QoS 0",
          );
        }
        const alias = packet.properties?.topic_alias;
        if (alias !== undefined) {
          const max = negotiated.topicAliasMaximum;
          if (alias < 1 || alias > max) {
            throw new MqttProtocolError(
              DisconnectReasonCode.Topic_Alias_invalid,
              `Invalid topic alias ${alias}`,
            );
          }
          if (packet.topic === "") {
            const mapped = this.#incomingAliasToTopic.get(alias);
            if (mapped === undefined) {
              throw new MqttProtocolError(
                DisconnectReasonCode.Protocol_Error,
                `Unknown topic alias ${alias}`,
              );
            }
            packet.topic = mapped;
          } else {
            this.#incomingAliasToTopic.set(alias, packet.topic);
          }
        }
        this.#enqueue(packet);
        return undefined;
      }
      case ControlPacketType.SubAck:
        if (
          packet.reason_codes.some(
            (code) =>
              code === SubAckReasonCode.Granted_QoS_1 ||
              code === SubAckReasonCode.Granted_QoS_2,
          )
        ) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "The broker granted a higher QoS than requested",
          );
        }
      // Fall through to resolve the pending request.
      case ControlPacketType.UnsubAck: {
        const pending = this.#pendingReplies.get(packet.packet_identifier);
        if (pending?.expected !== packet.type) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Unexpected ${ControlPacketType[packet.type]} for packet identifier ${packet.packet_identifier}`,
          );
        }
        if (packet.reason_codes.length !== pending.count) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Expected ${pending.count} reason code(s) in ${ControlPacketType[packet.type]}, got ${packet.reason_codes.length}`,
          );
        }
        this.#pendingReplies.delete(packet.packet_identifier);
        this.#freePacketIdentifiers.push(packet.packet_identifier);
        pending.resolve(packet);
        return undefined;
      }
      case ControlPacketType.Auth: {
        const reason = packet.reason_code ?? AuthReasonCode.Success;
        if (
          !negotiated.authenticationMethod ||
          (reason !== AuthReasonCode.Continue_authentication &&
            reason !== AuthReasonCode.Success) ||
          packet.properties?.authentication_method !==
            negotiated.authenticationMethod
        ) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "Invalid server AUTH packet",
          );
        }
        this.#enqueue(packet);
        return undefined;
      }
      case ControlPacketType.Disconnect:
        if (
          packet.properties?.session_expiry_interval !== undefined ||
          packet.reason_code ===
            DisconnectReasonCode.Disconnect_with_Will_Message
        ) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "Invalid server DISCONNECT packet",
          );
        }
        this.#enqueue(packet);
        return packet;
      default:
        throw new MqttProtocolError(
          DisconnectReasonCode.Protocol_Error,
          `Unexpected MQTT packet from the broker: ${ControlPacketType[packet.type]}`,
        );
    }
  }

  /** Sends a QoS 0 PUBLISH, using topic aliases when the broker supports them. */
  async publish(packet: ClientPublishPacket): Promise<void> {
    await this.#enqueuePublish(packet);
  }

  /**
   * Queues multiple QoS 0 publishes in iteration order. Resolves when all
   * packets have been written to the transport.
   */
  async publishMany(packets: Iterable<ClientPublishPacket>): Promise<void> {
    const writes = new Set<Promise<void>>();
    try {
      for (const packet of packets) {
        writes.add(this.#enqueuePublish(packet));
      }
    } catch (error) {
      // An iterator or packet validation may throw after submitting some of the packets.
      void Promise.allSettled(writes);
      throw error;
    }
    if (writes.size === 1) await writes.values().next().value;
    else if (writes.size > 1) await Promise.all(writes);
  }

  #enqueuePublish(packet: ClientPublishPacket): Promise<void> {
    assertQoS0(packet.qos);
    if (
      (packet.properties as { subscription_identifier?: unknown } | undefined)
        ?.subscription_identifier !== undefined
    ) {
      throw new Error(
        "Client PUBLISH packets must not contain a subscription_identifier",
      );
    }
    const writer = this.#writable;
    if (!writer || !this.isConnected) throw new Error("not connected");
    if (
      packet.retain &&
      this.#connectAck?.properties?.retain_available === false
    ) {
      throw new Error("The broker does not support retained messages");
    }
    const alias = packet.properties?.topic_alias;
    if (alias !== undefined && alias > this.#outgoingAliases.maximum) {
      throw new Error(`Topic alias ${alias} exceeds the broker maximum`);
    }
    const preview =
      alias === undefined
        ? this.#outgoingAliases.previewPublish(packet.topic)
        : undefined;
    const message = serializePublishPacket(packet, this.#writer, preview);
    const written = writer.write(message);
    if (preview) this.#outgoingAliases.commitPublish(packet.topic, preview);
    else if (alias !== undefined) this.#outgoingAliases.reserveExplicit(alias);
    return written;
  }

  /**
   * Sends an AUTH packet to the MQTT server.
   * https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.html#_Toc3901256
   * @param packet the auth packet to send
   * @returns a promise that resolves when the message was sent
   * @throws if the connection is not connected, the packet is invalid, or the write fails
   */
  async auth(packet: MakeSerializePacketType<AuthPacket>) {
    const writer = this.#writable;
    if (!writer || !writer.canWrite || this.#closing !== undefined) {
      throw new Error("not connected");
    }
    const negotiatedAuthMethod = this.#negotiatedConnect?.authenticationMethod;
    if (!negotiatedAuthMethod) {
      throw new Error(
        "Cannot send AUTH without an authentication_method negotiated in CONNECT",
      );
    }
    const reason = packet.reason_code ?? AuthReasonCode.Success;
    if (
      reason !== AuthReasonCode.Continue_authentication &&
      reason !== AuthReasonCode.Re_authenticate
    ) {
      throw new Error(
        `Invalid client AUTH reason code ${reason}: only Continue_authentication and Re_authenticate are permitted`,
      );
    }
    if (
      reason === AuthReasonCode.Re_authenticate &&
      this.#connectAck === undefined
    ) {
      throw new Error(
        "Cannot send AUTH with Re_authenticate before CONNACK is received",
      );
    }
    if (packet.properties?.authentication_method !== negotiatedAuthMethod) {
      throw new Error(
        `AUTH authentication_method must match the CONNECT authentication_method '${negotiatedAuthMethod}'`,
      );
    }

    const msg = serializeAuthPacket(packet, this.#writer);
    await writer.write(msg);
  }

  /**
   * Subscribes to a topic on the MQTT server.
   * @param packet the packet to subscribe, the packet_identifier is set automatically
   * @returns a promise that resolves with the SubAckPacket when at least one subscription succeeded
   * @throws if the connection is not connected, the write fails or no SubAckPacket is received
   */
  async subscribe(packet: ClientSubscribePacket): Promise<SubAckPacket> {
    const writer = this.#writable;
    if (!writer || !this.isConnected) throw new Error("not connected");
    const ackProps = this.#connectAck?.properties;
    if (
      ackProps?.subscription_identifiers_available === false &&
      packet.properties?.subscription_identifier !== undefined
    ) {
      throw new Error("The broker does not support subscription identifiers");
    }
    for (const subscription of packet.subscriptions) {
      assertQoS0(subscription.qos);
      if (
        ackProps?.shared_subscription_available === false &&
        subscription.topic.startsWith("$share/")
      ) {
        throw new Error("The broker does not support shared subscriptions");
      }
      if (
        ackProps?.wildcard_subscription_available === false &&
        (subscription.topic.includes("+") || subscription.topic.includes("#"))
      ) {
        throw new Error("The broker does not support wildcard subscriptions");
      }
    }
    const reply = await this.#request(
      ControlPacketType.SubAck,
      packet.subscriptions.length,
      (id) =>
        writer.write(
          serializeSubscribePacket(
            { ...packet, packet_identifier: id },
            this.#writer,
          ),
        ),
    );
    if (reply.type !== ControlPacketType.SubAck)
      throw new Error("Unexpected subscription acknowledgement");
    if (
      reply.reason_codes.every(
        (code) => code >= SubAckReasonCode.Unspecified_error,
      )
    ) {
      throw new Error("The MQTT broker rejected all subscriptions", {
        cause: reply,
      });
    }
    return reply;
  }

  /**
   * Unsubscribes from a topic on the MQTT server.
   * @param packet the packet to unsubscribe, the packet_identifier is set automatically
   * @returns a promise that resolves with the UnsubAckPacket when the unsubscription was successful
   * @throws if the connection is not connected, the write fails or no UnsubAckPacket is received
   */
  async unsubscribe(
    packet: MakeSerializePacketType<
      Omit<UnsubscribePacket, "packet_identifier">
    >,
  ): Promise<UnsubAckPacket> {
    const writer = this.#writable;
    if (!writer || !this.isConnected) throw new Error("not connected");
    const reply = await this.#request(
      ControlPacketType.UnsubAck,
      packet.topic_filters.length,
      (id) =>
        writer.write(
          serializeUnsubscribePacket(
            { ...packet, packet_identifier: id },
            this.#writer,
          ),
        ),
    );
    if (reply.type !== ControlPacketType.UnsubAck)
      throw new Error("Unexpected unsubscription acknowledgement");
    return reply;
  }
}
