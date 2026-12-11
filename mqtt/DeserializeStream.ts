/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import { DataReader } from "../helper/mod.ts";
import {
  type AllPacket,
  DisconnectReasonCode,
  type FixedHeader,
} from "./packets.ts";
import {
  deserializePacket,
  type PublishDeserializeOptions,
  readFixedHeader,
  type TopicAliasResolver,
} from "./deserialize.ts";

/** Maximum fixed header size: one type byte plus a four byte varint. */
const MAX_FIXED_HEADER_SIZE = 5;

/**
 * A protocol violation detected while deserializing incoming bytes. The reason
 * maps directly to the DISCONNECT code the client must send.
 */
export class MqttProtocolError extends Error {
  readonly reason: DisconnectReasonCode;

  constructor(
    reason: DisconnectReasonCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MqttProtocolError";
    this.reason = reason;
  }
}

/**
 * Upper bound for the buffer allocated as soon as the packet size is known.
 * Larger packets grow on demand so a bogus remaining length cannot force a
 * huge allocation.
 */
const INITIAL_PACKET_CAPACITY = 256 * 1024;

/**
 * A TransformStream that deserializes MQTT packets from a byte stream.
 * Handles partial packets and reassembly across chunk boundaries.
 * @see https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901285
 */
export class DeserializeStream implements Transformer<Uint8Array, AllPacket> {
  /** Optional deserialization configuration. */
  readonly options?: {
    publishDeserializeOptions?: PublishDeserializeOptions;
    resolveTopicAlias?: TopicAliasResolver;
    /** Maximum accepted packet size in bytes (0 or undefined = unlimited). */
    maximumPacketSize?: number;
  };

  /**
   * Creates a new DeserializeStream.
   *
   * Complete packets are parsed in place; payload and correlation-data views
   * therefore reference the input chunk. Producers must not reuse a chunk
   * after it was enqueued. Incomplete packets are copied into a private staging
   * buffer because they span multiple chunks.
   * @param options - Optional configuration
   * @param options.publishDeserializeOptions - How to deserialize PUBLISH payloads
   * @param options.resolveTopicAlias - Callback to resolve topic aliases
   * @param options.maximumPacketSize - Reject larger incoming packets
   */
  constructor(options?: {
    publishDeserializeOptions?: PublishDeserializeOptions;
    resolveTopicAlias?: TopicAliasResolver;
    maximumPacketSize?: number;
  }) {
    this.options = options;
  }

  /** Errors the stream and drops any staged data. */
  #fail(
    controller: TransformStreamDefaultController<AllPacket>,
    error: unknown,
    reason:
      | DisconnectReasonCode.Malformed_Packet
      | DisconnectReasonCode.Packet_too_large = DisconnectReasonCode.Malformed_Packet,
  ): void {
    const cause = Error.isError(error)
      ? error
      : new Error(`Error while deserializing: ${String(error)}`, {
          cause: error,
        });
    controller.error(
      cause instanceof MqttProtocolError
        ? cause
        : new MqttProtocolError(reason, cause.message, { cause }),
    );
    this.#clearPending();
  }

  /** Validates an announced packet size against the configured limit. */
  #checkLength(
    controller: TransformStreamDefaultController<AllPacket>,
    totalLength: number,
  ): boolean {
    const max = this.options?.maximumPacketSize ?? 0;
    if (max > 0 && totalLength > max) {
      this.#fail(
        controller,
        new Error(
          `Incoming MQTT packet is too large: ${totalLength} bytes, the configured maximum is ${max} bytes`,
        ),
        DisconnectReasonCode.Packet_too_large,
      );
      return false;
    }
    return true;
  }

  /**
   * Transforms incoming byte chunks into MQTT packets.
   * Handles partial packets across chunk boundaries.
   * @param chunk - Incoming byte data
   * @param controller - Transform stream controller
   */
  transform(
    rawChunk: Uint8Array,
    controller: TransformStreamDefaultController<AllPacket>,
  ) {
    // [MQTT-6.0.0-1] MQTT Control Packets MUST be sent in binary frames. A
    // WebSocket text frame arrives as a string and must fail as a protocol
    // violation. Use realm-independent `ArrayBuffer.isView` / tag checks so
    // `Uint8Array` / `ArrayBuffer` chunks from browser iframes or `WebSocketStream`
    // are accepted without copying.
    const raw: unknown = rawChunk;
    let chunk: Uint8Array;
    if (raw instanceof Uint8Array) {
      chunk = raw;
    } else if (ArrayBuffer.isView(raw)) {
      chunk = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    } else if (
      raw instanceof ArrayBuffer ||
      Object.prototype.toString.call(raw) === "[object ArrayBuffer]"
    ) {
      chunk = new Uint8Array(raw as ArrayBuffer);
    } else {
      this.#fail(
        controller,
        new Error("MQTT packets must be transmitted in binary frames"),
        DisconnectReasonCode.Malformed_Packet,
      );
      return;
    }
    let offset = 0;

    // Finish the packet that started in an earlier chunk. Only the bytes of
    // this packet are staged, everything after it is parsed in place below, so
    // a large packet costs O(n) instead of O(n^2).
    while (this.#pending !== undefined) {
      if (this.#expected === 0) {
        offset = this.#fill(chunk, offset, this.#pending.length);
        const reader = new DataReader(this.#pending.subarray(0, this.#filled));
        let fixedHeader: FixedHeader | undefined;
        try {
          fixedHeader = readFixedHeader(reader);
        } catch (e: unknown) {
          this.#fail(controller, e);
          return;
        }
        if (fixedHeader === undefined) {
          return; // fixed header is still incomplete
        }
        if (!this.#checkLength(controller, reader.pos + fixedHeader.length)) {
          return;
        }
        this.#header = fixedHeader;
        this.#headerSize = reader.pos;
        this.#expected = reader.pos + fixedHeader.length;
        if (this.#filled > this.#expected) {
          // The chunk contained bytes after this packet. They were copied into
          // the staging buffer only to parse the fixed header, so take them
          // from the chunk again.
          offset -= this.#filled - this.#expected;
          this.#filled = this.#expected;
        }
      }
      if (this.#filled < this.#expected) {
        offset = this.#fill(chunk, offset, this.#expected);
      }

      if (this.#filled < this.#expected) {
        return; // packet is still incomplete
      }

      const fixedHeader = this.#header;
      if (fixedHeader === undefined) {
        return; // unreachable: set together with #expected
      }
      const reader = new DataReader(this.#pending);
      reader.pos = this.#headerSize;
      try {
        controller.enqueue(
          deserializePacket(
            fixedHeader,
            reader,
            this.options?.publishDeserializeOptions,
            this.options?.resolveTopicAlias,
          ),
        );
      } catch (e) {
        this.#fail(controller, e);
        return;
      }
      // The staging buffer now belongs to the enqueued packet and is not
      // reused by this stream.
      this.#clearPending();
    }

    if (offset >= chunk.length) {
      return;
    }

    // Parse the remaining bytes of the chunk in place.
    const view = offset === 0 ? chunk : chunk.subarray(offset);
    const reader = new DataReader(view);
    while (reader.hasMoreData) {
      const pos = reader.pos;
      let fixedHeader: FixedHeader | undefined;
      try {
        fixedHeader = readFixedHeader(reader);
      } catch (e: unknown) {
        this.#fail(controller, e);
        return;
      }
      if (fixedHeader === undefined) {
        // Only the fixed header is missing, so at most five bytes are staged.
        const length = view.length - pos;
        this.#pending = new Uint8Array(Math.max(MAX_FIXED_HEADER_SIZE, length));
        this.#pending.set(view.subarray(pos));
        this.#filled = length;
        this.#expected = 0;
        this.#header = undefined;
        this.#headerSize = 0;
        return;
      }
      const headerSize = reader.pos - pos;
      if (!this.#checkLength(controller, headerSize + fixedHeader.length)) {
        return;
      }
      if (reader.remainingSize < fixedHeader.length) {
        const total = headerSize + fixedHeader.length;
        const received = view.length - pos;
        // Copy foreign chunks so a producer reusing its buffer cannot corrupt
        // the packet. The capacity is capped, larger packets grow on demand.
        this.#pending = new Uint8Array(
          Math.min(total, Math.max(received, INITIAL_PACKET_CAPACITY)),
        );
        this.#pending.set(view.subarray(pos));
        this.#filled = received;
        this.#expected = total;
        this.#header = fixedHeader;
        this.#headerSize = headerSize;
        return;
      }
      try {
        // Parsing in place avoids an allocation and memcpy for every complete
        // packet. The resulting packet views reference the input chunk.
        controller.enqueue(
          deserializePacket(
            fixedHeader,
            reader,
            this.options?.publishDeserializeOptions,
            this.options?.resolveTopicAlias,
          ),
        );
        reader.pos = pos + headerSize + fixedHeader.length;
      } catch (e) {
        this.#fail(controller, e);
        return;
      }
    }
  }

  /**
   * Copies as many bytes as possible from the chunk into the staging buffer,
   * up to `limit`. Returns the new offset into the chunk.
   */
  #fill(chunk: Uint8Array, offset: number, limit: number): number {
    let pending = this.#pending;
    if (pending === undefined) {
      return offset;
    }
    const need = Math.min(limit - this.#filled, chunk.length - offset);
    if (need <= 0) {
      return offset;
    }
    if (this.#filled + need > pending.length) {
      let capacity = pending.length === 0 ? 256 : pending.length * 2;
      while (capacity < this.#filled + need) {
        capacity *= 2;
      }
      capacity = Math.min(capacity, limit);
      const grown = new Uint8Array(capacity);
      grown.set(pending.subarray(0, this.#filled));
      this.#pending = grown;
      pending = grown;
    }
    pending.set(chunk.subarray(offset, offset + need), this.#filled);
    this.#filled += need;
    return offset + need;
  }

  /** Fails the stream if the underlying transport closed mid-packet. */
  flush(controller: TransformStreamDefaultController<AllPacket>): void {
    if (this.#pending !== undefined) {
      this.#fail(
        controller,
        new Error("Incomplete MQTT packet at the end of the stream"),
        DisconnectReasonCode.Malformed_Packet,
      );
    }
  }

  #clearPending(): void {
    this.#pending = undefined;
    this.#expected = 0;
    this.#filled = 0;
    this.#header = undefined;
    this.#headerSize = 0;
  }

  /** Staged bytes of an incomplete packet, including its fixed header. */
  #pending: Uint8Array | undefined;
  /** Bytes written into {@link #pending}. */
  #filled = 0;
  /** Total packet size, or 0 while the fixed header is incomplete. */
  #expected = 0;
  #header: FixedHeader | undefined;
  #headerSize = 0;
}
