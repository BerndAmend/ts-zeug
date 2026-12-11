/**
 * MQTT 5.0 client implementation.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import { abortable, deadline, delay } from "../helper/mod.ts";
import { streamifyWebSocket } from "../helper/websocket.ts";
import {
  type AllPacket,
  type AuthPacket,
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
import { TopicAliasMapper } from "./TopicAliasMapper.ts";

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
  const ts = new TransformStream<Uint8Array<ArrayBuffer>, AllPacket>(
    new DeserializeStream(options),
  );

  if (typeof address === "string") {
    address = new URL(address);
  }
  if (address.protocol === "ws:" || address.protocol === "wss:") {
    const WebSocketStreamCtor = (
      globalThis as unknown as {
        WebSocketStream?: new (
          url: string,
          options?: { protocols?: string[]; signal?: AbortSignal },
        ) => {
          closed?: Promise<unknown>;
          close?(): void;
          opened: Promise<{
            readable: ReadableStream<Uint8Array | string>;
            writable: WritableStream<Uint8Array | string>;
          }>;
        };
      }
    ).WebSocketStream;
    if (typeof WebSocketStreamCtor === "undefined") {
      const conn = streamifyWebSocket(address.toString(), "mqtt", signal);
      return {
        readable: conn.readable.pipeThrough(ts),
        writable: conn.writable,
      };
    }
    const wss = new WebSocketStreamCtor(address.toString(), {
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
    return {
      readable: (conn.readable as ReadableStream<Uint8Array>).pipeThrough(ts),
      writable: conn.writable,
    };
  }
  if (address.protocol === "tcp:" || address.protocol === "mqtt:") {
    const port = address.port === "" ? 1883 : Number.parseInt(address.port);
    const host = address.hostname.replace(/^\[|\]$/g, "");
    // Imported via `#socket` so browser bundles resolve to the browser stub.
    const { connectTcp } = await import("../helper/socket.ts");
    const conn = await connectTcp(host, port, signal);
    return {
      readable: conn.readable.pipeThrough(ts),
      writable: conn.writable,
    };
  }
  if (address.protocol === "tls:" || address.protocol === "mqtts:") {
    const port = address.port === "" ? 8883 : Number.parseInt(address.port);
    const host = address.hostname.replace(/^\[|\]$/g, "");
    const { connectTls } = await import("../helper/socket.ts");
    const conn = await connectTls(host, port, signal);
    return {
      readable: conn.readable.pipeThrough(ts),
      writable: conn.writable,
    };
  }
  if (address.protocol === "unix:") {
    const { connectUnix } = await import("../helper/socket.ts");
    const conn = await connectUnix(address.pathname, signal);
    return {
      readable: conn.readable.pipeThrough(ts),
      writable: conn.writable,
    };
  }

  throw new Error(`Unsupported protocol ${address.protocol}`);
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

  constructor(
    private readonly transport: WritableStreamDefaultWriter,
    private readonly onError: (error: Error) => void,
  ) {}

  get canWrite(): boolean {
    return this.#failure === undefined && this.#finalWrite === undefined;
  }

  /** Queues the final packet after existing writes and seals the queue. */
  finish(bytes: Uint8Array): Promise<void> {
    return (this.#finalWrite ??= this.write(bytes));
  }

  write(bytes: Uint8Array): Promise<void> {
    if (this.#failure) throw this.#failure;
    if (this.#finalWrite) throw new Error("The MQTT transport is closing");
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

/** PUBLISH settings for the QoS 0 client. */
export type ClientPublishPacket = QoS0<
  Omit<MakeSerializePacketType<PublishPacket>, "packet_identifier" | "dup">
> & { packet_identifier?: never; dup?: false };

/** SUBSCRIBE settings for the QoS 0 client. */
export type ClientSubscribePacket = Omit<
  SubscribePacket,
  "type" | "packet_identifier" | "subscriptions"
> & { subscriptions: QoS0<SubscribePacket["subscriptions"][number]>[] };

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
  #connectPacket: ClientConnectPacket;
  #connectAck?: ConnAckPacket;
  #messageHandlerPromise?: Promise<void>;
  #closing?: Promise<void>;
  #reconnectAbort = new AbortController();
  #source = new ClientSource();
  #readable = new ReadableStream<AllPacket | CustomPackets>(this.#source);
  #outgoingAliasMapper = new TopicAliasMapper();
  #incomingAliasToTopic = new Map<number, Topic>();
  #nextPacketIdentifier = 1;
  #freePacketIdentifiers: PacketIdentifier[] = [];
  #pendingReplies = new Map<
    number,
    PromiseWithResolvers<AllPacket> & {
      expected: ControlPacketType;
    }
  >();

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
    write: (id: PacketIdentifier) => Promise<void>,
  ): Promise<AllPacket> {
    const id = this.#allocatePacketIdentifier();
    const pending = { ...Promise.withResolvers<AllPacket>(), expected };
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

  /**
   * Closes the connection to the MQTT server.
   * If the connection was closed successfully, the readable stream is closed.
   * @param disconnectPacket optional disconnect packet to send to the server
   * @returns when the connection was closed
   */
  async close(disconnectPacket?: DisconnectPacket) {
    const handler = this.#messageHandlerPromise;
    if (!handler) return;
    this.#closing ??= this.#disconnect(handler, disconnectPacket);
    await this.#closing;
  }

  async #disconnect(
    handler: Promise<void>,
    packet?: DisconnectPacket,
  ): Promise<void> {
    this.#source.enqueue({ type: CustomPacketType.CloseLocally });
    const writer = this.#writable;
    try {
      if (writer && this.#connectAck) {
        await deadline(
          writer.finish(serializeDisconnectPacket(packet ?? {}, this.#writer)),
          1000,
        );
      }
    } catch {
      // The transport can close before sending DISCONNECT.
    } finally {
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
      const attempt = new AbortController();
      const attemptSignal = AbortSignal.any([signal, attempt.signal]);
      let reader: ReadableStreamDefaultReader<AllPacket> | undefined;
      let writer: PacketWriter | undefined;
      let pingTimer: ReturnType<typeof setInterval> | undefined;
      try {
        const handshakeTimeout = AbortSignal.timeout(
          this.properties?.connectTimeout ??
            DefaultClientProperties.connectTimeout,
        );
        const handshake = AbortSignal.any([attemptSignal, handshakeTimeout]);
        const connection = await connectLowLevel(this.address, {
          publishDeserializeOptions: this.properties?.publishDeserializeOptions,
          maximumPacketSize:
            this.#connectPacket.properties?.maximum_packet_size,
          signal: handshake,
        });
        reader = connection.readable.getReader();
        writer = new PacketWriter(connection.writable.getWriter(), (error) => {
          if (this.#connectAck && !this.#closing && !attemptSignal.aborted) {
            this.#source.enqueue({ type: CustomPacketType.Error, msg: error });
            attempt.abort(error);
          }
        });
        this.#writer.maximumPacketSize = undefined;
        assertQoS0(this.#connectPacket.will?.qos);
        await abortable(
          writer.write(
            serializeConnectPacket(this.#connectPacket, this.#writer),
          ),
          handshake,
        );
        this.#writable = writer;
        const ack = await this.#readConnAck(reader, handshake);
        if (ack.connect_reason_code !== ConnectReasonCode.Success) {
          const permanent = this.#isPermanentConnectionRefusal(
            ack.connect_reason_code,
          );
          this.#source.enqueue(ack);
          this.#source.enqueue({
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

        if (
          !this.#connectPacket.client_id &&
          ack.properties?.assigned_client_id
        ) {
          this.#connectPacket.client_id = ack.properties.assigned_client_id;
        }
        this.#writer.maximumPacketSize = ack.properties?.maximum_packet_size;
        this.#outgoingAliasMapper.maximum =
          ack.properties?.topic_alias_maximum ?? 0;
        this.#incomingAliasToTopic.clear();
        this.#connectAck = ack;
        this.#source.enqueue(ack);

        const keepalive =
          ack.properties?.server_keep_alive ??
          this.#connectPacket.keepalive ??
          0;
        let awaitingPing = false;
        if (keepalive > 0) {
          const pingWriter = writer;
          pingTimer = setInterval(
            () => {
              if (!pingWriter.canWrite) return;
              if (awaitingPing) {
                this.#source.enqueue({ type: CustomPacketType.PingFailed });
                attempt.abort();
                return;
              }
              awaitingPing = true;
              void Promise.resolve()
                .then(() =>
                  pingWriter.canWrite
                    ? pingWriter.write(PingReqMessage)
                    : undefined,
                )
                .catch(() => {
                  attempt.abort();
                });
            },
            keepalive * 1000 - 100,
          );
        }
        while (!attemptSignal.aborted) {
          const result = await abortable(reader.read(), attemptSignal);
          if (result.done) break;
          if (result.value.type === ControlPacketType.PingResp)
            awaitingPing = false;
          else if (!this.#dispatch(result.value)) break;
        }
      } catch (error: unknown) {
        if (!attemptSignal.aborted) {
          clearInterval(pingTimer);
          let finalWrite: Promise<void> | undefined;
          if (
            error instanceof MqttProtocolError &&
            this.#connectAck &&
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
          this.#source.enqueue({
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
        const connected = this.#connectAck !== undefined;
        this.#connectAck = undefined;
        this.#writable = undefined;
        this.#clearPendingReplies();
        void reader?.cancel().catch(() => undefined);
        writer?.stop();
        if (connected && !signal.aborted && !this.#closing)
          this.#source.enqueue({ type: CustomPacketType.ConnectionClosed });
      }
    } while (await this.#waitBeforeReconnect(signal));
  }

  async #readConnAck(
    reader: ReadableStreamDefaultReader<AllPacket>,
    signal: AbortSignal,
  ): Promise<ConnAckPacket> {
    while (true) {
      const result = await abortable(reader.read(), signal);
      if (result.done) throw new Error("No ConnAck");
      if (result.value.type === ControlPacketType.ConnAck) return result.value;
      if (
        result.value.type !== ControlPacketType.Auth ||
        !this.#connectPacket.properties?.authentication_method
      ) {
        throw new Error(
          "Expected CONNACK or an enhanced authentication packet",
        );
      }
      this.#source.enqueue(result.value);
    }
  }

  #dispatch(packet: AllPacket): boolean {
    switch (packet.type) {
      case ControlPacketType.Publish: {
        if (
          (packet.qos ?? QoS.At_most_once_delivery) !==
          QoS.At_most_once_delivery
        ) {
          throw new MqttProtocolError(
            DisconnectReasonCode.QoS_not_supported,
            "The MQTT client only supports QoS 0",
          );
        }
        const alias = packet.properties?.topic_alias;
        if (alias !== undefined) {
          const max = this.#connectPacket.properties?.topic_alias_maximum ?? 0;
          if (
            alias > max ||
            (packet.topic === "" && !this.#incomingAliasToTopic.has(alias))
          ) {
            throw new MqttProtocolError(
              DisconnectReasonCode.Topic_Alias_invalid,
              `Invalid topic alias ${alias}`,
            );
          }
          if (packet.topic === "")
            packet.topic =
              this.#incomingAliasToTopic.get(alias) ?? packet.topic;
          else this.#incomingAliasToTopic.set(alias, packet.topic);
        }
        this.#source.enqueue(packet);
        return true;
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
        if (pending?.expected === packet.type) pending.resolve(packet);
        return true;
      }
      case ControlPacketType.Auth:
        if (!this.#connectPacket.properties?.authentication_method) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "Unexpected AUTH packet without an authentication method",
          );
        }
        this.#source.enqueue(packet);
        return true;
      case ControlPacketType.Disconnect:
        this.#source.enqueue(packet);
        return false;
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
    const writer = this.#writable;
    if (!writer || !this.isConnected) throw new Error("not connected");
    if (
      packet.retain &&
      this.#connectAck?.properties?.retain_available === false
    ) {
      throw new Error("The broker does not support retained messages");
    }
    const preview =
      packet.properties?.topic_alias === undefined
        ? this.#outgoingAliasMapper.previewPublish(packet.topic)
        : undefined;
    const alias = packet.properties?.topic_alias;
    if (alias !== undefined && alias > this.#outgoingAliasMapper.maximum) {
      throw new Error(`Topic alias ${alias} exceeds the broker maximum`);
    }
    // Explicit aliases and automatic aliases share the broker's namespace.
    const message = serializePublishPacket(packet, this.#writer, preview);
    const written = writer.write(message);
    if (preview) this.#outgoingAliasMapper.commitPublish(packet.topic, preview);
    else if (alias !== undefined) this.#outgoingAliasMapper.reset();
    return written;
  }

  /**
   * Sends an AUTH packet to the MQTT server.
   * https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.html#_Toc3901256
   * @param packet the auth packet to send
   * @returns a promise that resolves when the message was sent
   * @throws if the connection is not connected or the write fails
   */
  async auth(packet: MakeSerializePacketType<AuthPacket>) {
    const writer = this.#writable;
    if (!writer || !writer.canWrite || this.#closing !== undefined) {
      throw new Error("not connected");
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
    for (const subscription of packet.subscriptions)
      assertQoS0(subscription.qos);
    const reply = await this.#request(ControlPacketType.SubAck, (id) =>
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
    const reply = await this.#request(ControlPacketType.UnsubAck, (id) =>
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
