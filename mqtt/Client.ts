/**
 * MQTT 5.0 client implementation.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import { abortable, deadline, delay } from "../helper/mod.ts";
import { openWebSocket } from "../helper/websocket.ts";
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
  MqttProtocolError,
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

import { PublishDeserializeOptions } from "./deserialize.ts";

import { DeserializeStream } from "./DeserializeStream.ts";
import { type AliasPreview, TopicAliasMapper } from "./TopicAliasMapper.ts";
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

type WebSocketStreamConstructor = new (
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

function wrapError(error: unknown, fallback: string): Error {
  return Error.isError(error) ? error : new Error(fallback, { cause: error });
}

async function openTransport(
  url: URL,
  signal?: AbortSignal,
): Promise<{
  readable: ReadableStream<Uint8Array | string>;
  writable: LowLevelConnection["writable"];
}> {
  if (url.protocol === "ws:" || url.protocol === "wss:") {
    const WebSocketStreamCtor = (
      globalThis as unknown as {
        WebSocketStream?: WebSocketStreamConstructor;
      }
    ).WebSocketStream;
    if (typeof WebSocketStreamCtor === "undefined") {
      return await openWebSocket(url.toString(), {
        protocols: "mqtt",
        expectedProtocol: "mqtt",
        signal,
      });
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
        `WebSocket server did not select the 'mqtt' subprotocol (got '${
          conn.protocol ?? ""
        }')`,
      );
    }
    return conn;
  }
  // Rewritten to `#socket` by scripts/build.mjs so browser bundles resolve to the browser stub.
  const socket = await import("../helper/socket.ts");
  if (url.protocol === "unix:") {
    return await socket.connectUnix(url.pathname, signal);
  }
  const isTls = url.protocol === "tls:" || url.protocol === "mqtts:";
  const port =
    url.port === "" ? (isTls ? 8883 : 1883) : Number.parseInt(url.port);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return isTls
    ? await socket.connectTls(host, port, signal)
    : await socket.connectTcp(host, port, signal);
}

/**
 * You may also want to have a look at the Client
 */
export async function connectLowLevel(
  address: URL | string,
  options?: {
    publishDeserializeOptions?: PublishDeserializeOptions;
    maximumPacketSize?: number;
    signal?: AbortSignal;
  },
): Promise<LowLevelConnection> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const conn = await openTransport(parseAddress(address), signal);
  const ts = new TransformStream<Uint8Array<ArrayBuffer>, AllPacket>(
    new DeserializeStream(options),
  );
  return {
    readable: (conn.readable as ReadableStream<Uint8Array>).pipeThrough(ts),
    writable: conn.writable,
  };
}

const MAX_WRITE_BATCH_BYTES = 256 * 1024;
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;

type WriteBatch = {
  promise: Promise<undefined>;
  resolve: (value: undefined) => void;
  reject: (reason?: unknown) => void;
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
  #lastWriteTime = performance.now();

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

  get lastWriteTime(): number {
    return this.#lastWriteTime;
  }

  /** Queues the final packet after existing writes and seals the queue. */
  finish(bytes: Uint8Array): Promise<void> {
    if (!this.#finalWrite) {
      this.#finalWrite = this.write(bytes, true);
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
    if (this.#failure) return;
    await this.transport.close();
    this.#failure ??= new Error("The MQTT transport closed");
  }

  write(bytes: Uint8Array, bypassQueueLimit = false): Promise<void> {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#finalWrite || this.#closing) {
      return Promise.reject(new Error("The MQTT transport is closing"));
    }
    const queuedBytes =
      (this.#active?.byteLength ?? 0) + (this.#pending?.byteLength ?? 0);
    if (
      !bypassQueueLimit &&
      queuedBytes + bytes.byteLength > MAX_QUEUED_BYTES
    ) {
      return Promise.reject(
        new Error("The outgoing MQTT write queue exceeded its limit"),
      );
    }
    let batch = this.#pending;
    if (!batch) {
      let resolve!: (value: undefined) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<undefined>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      batch = {
        promise,
        resolve,
        reject,
        packets: [bytes],
        byteLength: bytes.byteLength,
      };
      this.#pending = batch;
      if (!this.#active) {
        queueMicrotask(() => {
          void this.#flush();
        });
      }
      return promise;
    }
    batch.packets.push(bytes);
    batch.byteLength += bytes.byteLength;
    return batch.promise;
  }

  stop(error = new Error("The MQTT transport closed")): void {
    if (this.#failure) return;
    this.#failure = error;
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
        const packets = batch.packets;
        if (packets.length === 1 || batch.byteLength <= MAX_WRITE_BATCH_BYTES) {
          await this.#writeChunk(packets, 0, packets.length, batch.byteLength);
        } else {
          let start = 0;
          let size = 0;
          for (let i = 0; i < packets.length; i++) {
            const packet = packets[i];
            if (!packet) continue;
            if (size > 0 && size + packet.byteLength > MAX_WRITE_BATCH_BYTES) {
              await this.#writeChunk(packets, start, i, size);
              start = i;
              size = 0;
            }
            size += packet.byteLength;
          }
          if (start < packets.length) {
            await this.#writeChunk(packets, start, packets.length, size);
          }
        }
        batch.resolve(undefined);
      } catch (error: unknown) {
        if (!this.#failure) {
          const failure = wrapError(error, "The MQTT write failed");
          this.stop(failure);
          this.onError(failure);
        }
      } finally {
        this.#active = undefined;
      }
    }
  }

  #writeChunk(
    packets: Uint8Array[],
    start: number,
    end: number,
    size: number,
  ): Promise<void> {
    if (this.#failure) throw this.#failure;
    const count = end - start;
    if (count <= 0) return Promise.resolve();
    this.#lastWriteTime = performance.now();
    if (count === 1) {
      const first = packets[start];
      return first ? this.transport.write(first) : Promise.resolve();
    }

    const combined = new Uint8Array(size);
    let offset = 0;
    for (let i = start; i < end; i++) {
      const packet = packets[i];
      if (!packet) continue;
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

// MQTT 5.0 Table 3-13: Reason codes permitted in a client-sent DISCONNECT.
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
]);

// CONNACK reason codes where retrying the identical CONNECT packet is futile.
const PERMANENT_CONNECT_REFUSALS = new Set<ConnectReasonCode>([
  ConnectReasonCode.Malformed_Packet,
  ConnectReasonCode.Protocol_Error,
  ConnectReasonCode.Unsupported_Protocol_Version,
  ConnectReasonCode.Client_Identifier_not_valid,
  ConnectReasonCode.Bad_User_Name_or_Password,
  ConnectReasonCode.Not_authorized,
  ConnectReasonCode.Banned,
  ConnectReasonCode.Bad_authentication_method,
  ConnectReasonCode.Topic_Name_invalid,
  ConnectReasonCode.Packet_too_large,
  ConnectReasonCode.Payload_format_invalid,
  ConnectReasonCode.Retain_not_supported,
  ConnectReasonCode.QoS_not_supported,
  ConnectReasonCode.Use_another_server,
  ConnectReasonCode.Server_moved,
]);

// Server DISCONNECT reason codes that should stop automatic reconnection.
const PERMANENT_DISCONNECT_REASONS = new Set<DisconnectReasonCode>([
  DisconnectReasonCode.Not_authorized,
  DisconnectReasonCode.Session_taken_over,
  DisconnectReasonCode.Use_another_server,
  DisconnectReasonCode.Server_moved,
]);

type NegotiatedConnectParams = {
  authenticationMethod?: string;
  topicAliasMaximum: number;
  cleanStart: boolean;
  sessionExpiryInterval: number;
  keepalive: number;
  maximumPacketSize?: number;
};

type PendingReply = {
  expected: ControlPacketType.SubAck | ControlPacketType.UnsubAck;
  count: number;
  resolve: (packet: AllPacket) => void;
  reject: (error: Error) => void;
};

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
  #reconnectAbort?: AbortController;
  #source = new ClientSource();
  #readable = new ReadableStream<AllPacket | CustomPackets>(this.#source);
  #outgoingAliases = new TopicAliasMapper();
  #publishOverride: AliasPreview = { topic_alias: 0 };
  #incomingAliasToTopic: (Topic | undefined)[] = [];
  #nextPacketIdentifier = 1;
  #freePacketIdentifiers: PacketIdentifier[] = [];
  #pendingReplies = new Map<number, PendingReply>();

  #enqueue(packet: AllPacket | CustomPackets): void {
    if (this.#closing !== undefined) return;
    this.#source.enqueue(packet);
  }

  #requireWriter(): PacketWriter {
    const writer = this.#writable;
    if (!writer || !this.isConnected) throw new Error("not connected");
    return writer;
  }

  #allocatePacketIdentifier(): PacketIdentifier {
    const free = this.#freePacketIdentifiers.pop();
    if (free !== undefined) return free;
    if (this.#nextPacketIdentifier > 65535) {
      throw new Error("Too many pending replies, max is 65535");
    }
    return this.#nextPacketIdentifier++ as PacketIdentifier;
  }

  #clearPendingReplies() {
    for (const reply of this.#pendingReplies.values()) {
      reply.reject(new Error("Connection closed before the acknowledgement"));
    }
    this.#pendingReplies.clear();
    this.#freePacketIdentifiers.length = 0;
    this.#nextPacketIdentifier = 1;
  }

  #request<T extends SubAckPacket | UnsubAckPacket>(
    expected: T["type"],
    count: number,
    write: (id: PacketIdentifier) => Promise<void>,
  ): Promise<T> {
    const id = this.#allocatePacketIdentifier();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let writeDone = false;
      let reply: AllPacket | undefined;
      const cleanup = () => {
        if (this.#pendingReplies.get(id) === pending) {
          this.#pendingReplies.delete(id);
          this.#freePacketIdentifiers.push(id);
        }
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(wrapError(error, "The MQTT request failed"));
      };
      const pending: PendingReply = {
        expected,
        count,
        resolve: (packet) => {
          if (settled) return;
          reply = packet;
          if (writeDone) {
            settled = true;
            cleanup();
            resolve(packet as T);
          }
        },
        reject: fail,
      };
      this.#pendingReplies.set(id, pending);
      let writePromise: Promise<void>;
      try {
        writePromise = write(id);
      } catch (error: unknown) {
        fail(error);
        return;
      }
      writePromise.then(() => {
        if (settled) return;
        writeDone = true;
        if (reply !== undefined) {
          settled = true;
          cleanup();
          resolve(reply as T);
        }
      }, fail);
    });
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
      this.#reconnectAbort?.abort();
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
    this.#reconnectAbort = undefined;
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
            msg: wrapError(error, "Invalid MQTT client configuration"),
          });
        }
        return;
      }

      const attempt = new AbortController();
      const attemptSignal = AbortSignal.any([signal, attempt.signal]);
      let reader: ReadableStreamDefaultReader<AllPacket> | undefined;
      let onAttemptAbort: (() => void) | undefined;
      let writer: PacketWriter | undefined;
      let pingTimer: ReturnType<typeof setTimeout> | undefined;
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
          const permanent =
            ack.connect_reason_code !== undefined &&
            PERMANENT_CONNECT_REFUSALS.has(ack.connect_reason_code);
          this.#enqueue(ack);
          this.#enqueue({
            type: permanent
              ? CustomPacketType.ConnectionRefused
              : CustomPacketType.FailedConnectionAttempt,
            msg:
              ack.properties?.reason_string ??
              `ConnAck ${
                ConnectReasonCode[
                  ack.connect_reason_code ?? ConnectReasonCode.Unspecified_error
                ]
              }`,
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
        this.#outgoingAliases.maximum =
          ack.properties?.topic_alias_maximum ?? 0;
        this.#incomingAliasToTopic.length = 0;
        this.#connectAck = ack;
        this.#enqueue(ack);

        const keepalive =
          ack.properties?.server_keep_alive ?? negotiated.keepalive;
        let awaitingPing = false;
        const pingIntervalMs = Math.max(100, keepalive * 1000 - 100);
        const pingTimeoutMs = Math.min(keepalive * 1000, 15_000);
        const pingWriter = writer;
        const failPing = () => {
          if (attemptSignal.aborted || this.#closing || !awaitingPing) return;
          pingTimer = undefined;
          this.#enqueue({ type: CustomPacketType.PingFailed });
          attempt.abort();
        };
        const armPing = (delayMs = pingIntervalMs) => {
          if (keepalive <= 0 || attemptSignal.aborted || this.#closing) return;
          clearTimeout(pingTimer);
          pingTimer = setTimeout(() => {
            if (
              !pingWriter.canWrite ||
              attemptSignal.aborted ||
              this.#closing
            ) {
              return;
            }
            const elapsed = performance.now() - pingWriter.lastWriteTime;
            if (elapsed >= 0 && elapsed < pingIntervalMs) {
              armPing(Math.max(1, pingIntervalMs - elapsed));
              return;
            }
            awaitingPing = true;
            pingTimer = setTimeout(failPing, pingTimeoutMs);
            void pingWriter
              .write(PingReqMessage, true)
              .catch((error: unknown) => {
                if (!attemptSignal.aborted && !this.#closing) {
                  clearTimeout(pingTimer);
                  pingTimer = undefined;
                  this.#enqueue({
                    type: CustomPacketType.Error,
                    msg: wrapError(error, "Failed to send PINGREQ"),
                  });
                  attempt.abort(error);
                }
              });
          }, delayMs);
        };
        armPing();
        const activeReader = reader;
        onAttemptAbort = () => {
          void activeReader.cancel().catch(() => undefined);
        };
        attemptSignal.addEventListener("abort", onAttemptAbort, { once: true });
        const isStopped = () =>
          attemptSignal.aborted || this.#closing !== undefined;
        while (!isStopped()) {
          const result = await reader.read();
          if (result.done || isStopped()) break;
          if (result.value.type === ControlPacketType.PingResp) {
            awaitingPing = false;
            armPing();
          } else {
            const disconnect = this.#dispatch(result.value, negotiated);
            if (disconnect !== undefined) {
              if (
                disconnect.reason_code !== undefined &&
                PERMANENT_DISCONNECT_REASONS.has(disconnect.reason_code)
              ) {
                permanentDisconnect = disconnect;
              }
              break;
            }
          }
        }
      } catch (error: unknown) {
        if (!attemptSignal.aborted && !this.#closing) {
          clearTimeout(pingTimer);
          pingTimer = undefined;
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
          this.#enqueue({
            type: this.#connectAck
              ? CustomPacketType.Error
              : CustomPacketType.FailedConnectionAttempt,
            msg: wrapError(error, "The MQTT connection failed"),
          });
          if (finalWrite) {
            await deadline(finalWrite, 1000, { signal }).catch(() => undefined);
          }
        }
      } finally {
        if (onAttemptAbort) {
          attemptSignal.removeEventListener("abort", onAttemptAbort);
        }
        clearTimeout(pingTimer);
        pingTimer = undefined;
        const connected = this.#connectAck !== undefined;
        this.#connectAck = undefined;
        this.#negotiatedConnect = undefined;
        this.#writable = undefined;
        this.#incomingAliasToTopic.length = 0;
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
                `Disconnect ${
                  DisconnectReasonCode[
                    permanentDisconnect.reason_code ??
                      DisconnectReasonCode.Normal_disconnection
                  ]
                }`,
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
            const mapped = this.#incomingAliasToTopic[alias];
            if (mapped === undefined) {
              throw new MqttProtocolError(
                DisconnectReasonCode.Protocol_Error,
                `Unknown topic alias ${alias}`,
              );
            }
            packet.topic = mapped;
          } else {
            this.#incomingAliasToTopic[alias] = packet.topic;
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
            `Unexpected ${
              ControlPacketType[packet.type]
            } for packet identifier ${packet.packet_identifier}`,
          );
        }
        if (packet.reason_codes.length !== pending.count) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Expected ${pending.count} reason code(s) in ${
              ControlPacketType[packet.type]
            }, got ${packet.reason_codes.length}`,
          );
        }
        this.#pendingReplies.delete(packet.packet_identifier);
        this.#freePacketIdentifiers.push(packet.packet_identifier);
        pending.resolve(packet);
        return undefined;
      }
      case ControlPacketType.Auth: {
        const reason = packet.reason_code ?? AuthReasonCode.Success;
        const authMethod = packet.properties?.authentication_method;
        if (
          !negotiated.authenticationMethod ||
          (reason !== AuthReasonCode.Continue_authentication &&
            reason !== AuthReasonCode.Success) ||
          (reason === AuthReasonCode.Continue_authentication &&
            authMethod !== negotiated.authenticationMethod) ||
          (authMethod !== undefined &&
            authMethod !== negotiated.authenticationMethod)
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
          `Unexpected MQTT packet from the broker: ${
            ControlPacketType[packet.type]
          }`,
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
    let firstWrite: Promise<void> | undefined;
    let extraWrites: Set<Promise<void>> | undefined;
    try {
      for (const packet of packets) {
        const written = this.#enqueuePublish(packet);
        if (firstWrite === undefined) {
          firstWrite = written;
        } else if (written !== firstWrite) {
          if (extraWrites === undefined) {
            extraWrites = new Set<Promise<void>>();
            extraWrites.add(firstWrite);
          }
          extraWrites.add(written);
        }
      }
    } catch (error) {
      // An iterator or packet validation may throw after submitting some of the packets.
      if (extraWrites !== undefined) {
        void Promise.allSettled(extraWrites);
      } else if (firstWrite !== undefined) {
        void firstWrite.catch(() => undefined);
      }
      throw error;
    }
    if (extraWrites !== undefined) {
      await Promise.all(extraWrites);
    } else if (firstWrite !== undefined) {
      await firstWrite;
    }
  }

  #enqueuePublish(packet: ClientPublishPacket): Promise<void> {
    assertQoS0(packet.qos);
    const props = packet.properties;
    let alias: number | undefined;
    if (props !== undefined) {
      if (
        (props as { subscription_identifier?: unknown })
          .subscription_identifier !== undefined
      ) {
        throw new Error(
          "Client PUBLISH packets must not contain a subscription_identifier",
        );
      }
      alias = props.topic_alias;
    }
    const writer = this.#requireWriter();
    if (
      packet.retain &&
      this.#connectAck?.properties?.retain_available === false
    ) {
      throw new Error("The broker does not support retained messages");
    }
    if (alias !== undefined && alias > this.#outgoingAliases.maximum) {
      throw new Error(`Topic alias ${alias} exceeds the broker maximum`);
    }
    const hasPreview =
      alias === undefined &&
      this.#outgoingAliases.previewPublishInto(
        packet.topic,
        this.#publishOverride,
      );
    const message = serializePublishPacket(
      packet,
      this.#writer,
      hasPreview ? this.#publishOverride : undefined,
    );
    const written = writer.write(message);
    if (hasPreview) {
      this.#outgoingAliases.commitPublish(packet.topic, this.#publishOverride);
    } else if (alias !== undefined) {
      this.#outgoingAliases.reserveExplicit(alias);
    }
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
    const writer = this.#requireWriter();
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
    const reply = await this.#request<SubAckPacket>(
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
    const writer = this.#requireWriter();
    return await this.#request<UnsubAckPacket>(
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
  }
}
