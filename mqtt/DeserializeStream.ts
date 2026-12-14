/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import { DataReader } from "../helper/mod.ts";
import { isArrayBuffer, isSharedArrayBuffer } from "../helper/internal.ts";
import {
  type AllPacket,
  DisconnectReasonCode,
  type FixedHeader,
  maxFixedHeaderSize,
  MqttProtocolError,
} from "./packets.ts";
import {
  deserializePacket,
  type PublishDeserializeOptions,
  readFixedHeader,
} from "./deserialize.ts";

/**
 * Upper bound for the contiguous staging buffer allocated as soon as the
 * packet size is known. Larger fragmented packets stage incoming chunks in a
 * list and coalesce once when all bytes have arrived, so a bogus remaining
 * length cannot force a huge allocation.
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
   * @param options.maximumPacketSize - Reject larger incoming packets
   */
  constructor(options?: {
    publishDeserializeOptions?: PublishDeserializeOptions;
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

  #enqueuePacket(
    controller: TransformStreamDefaultController<AllPacket>,
    fixedHeader: FixedHeader,
    reader: DataReader,
  ): boolean {
    try {
      controller.enqueue(
        deserializePacket(
          fixedHeader,
          reader,
          this.options?.publishDeserializeOptions,
        ),
      );
      return true;
    } catch (e) {
      this.#fail(controller, e);
      return false;
    }
  }

  /**
   * Transforms incoming byte chunks into MQTT packets.
   * Handles partial packets across chunk boundaries.
   * @param rawChunk - Incoming byte data
   * @param controller - Transform stream controller
   */
  transform(
    rawChunk: Uint8Array,
    controller: TransformStreamDefaultController<AllPacket>,
  ) {
    // [MQTT-6.0.0-1] MQTT Control Packets MUST be sent in binary frames. A
    // WebSocket text frame arrives as a string and must fail as a protocol
    // violation.
    const raw: unknown = rawChunk;
    let chunk: Uint8Array;
    if (raw instanceof Uint8Array) {
      chunk = raw;
    } else if (ArrayBuffer.isView(raw)) {
      chunk = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    } else if (isArrayBuffer(raw) || isSharedArrayBuffer(raw)) {
      chunk = new Uint8Array(raw);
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
    // this packet are staged; everything after it is parsed in place below.
    if (this.#pending !== undefined || this.#pendingChunks !== undefined) {
      if (this.#pending !== undefined && this.#expected === 0) {
        offset = this.#fillPending(chunk, offset, this.#pending.length);
        const reader = new DataReader(this.#pending.subarray(0, this.#filled));
        let fixedHeader: FixedHeader | undefined;
        try {
          fixedHeader = readFixedHeader(reader);
        } catch (e: unknown) {
          this.#fail(controller, e);
          return;
        }
        if (fixedHeader === undefined) return; // fixed header is still incomplete
        const total = reader.pos + fixedHeader.length;
        if (!this.#checkLength(controller, total)) {
          return;
        }
        this.#header = fixedHeader;
        this.#headerSize = reader.pos;
        this.#expected = total;
        if (this.#filled > total) {
          offset -= this.#filled - total;
          this.#filled = total;
        }
        if (this.#filled < total) {
          if (total <= INITIAL_PACKET_CAPACITY) {
            if (this.#pending.length < total) {
              const sized = new Uint8Array(total);
              sized.set(this.#pending.subarray(0, this.#filled));
              this.#pending = sized;
            }
          } else {
            // Large packet: stage chunks and coalesce once when complete.
            this.#pendingChunks = [this.#pending.subarray(0, this.#filled)];
            this.#pending = undefined;
          }
        }
      }

      if (this.#pendingChunks !== undefined) {
        if (this.#filled < this.#expected) {
          const need = Math.min(
            this.#expected - this.#filled,
            chunk.length - offset,
          );
          if (need > 0) {
            this.#pendingChunks.push(
              offset === 0 && need === chunk.length
                ? chunk
                : chunk.subarray(offset, offset + need),
            );
            this.#filled += need;
            offset += need;
          }
        }
        if (this.#filled < this.#expected || this.#header === undefined) {
          return; // packet is still incomplete
        }
        const assembled = new Uint8Array(this.#expected);
        let writeOffset = 0;
        for (const part of this.#pendingChunks) {
          assembled.set(part, writeOffset);
          writeOffset += part.byteLength;
        }
        const reader = new DataReader(assembled);
        reader.pos = this.#headerSize;
        if (!this.#enqueuePacket(controller, this.#header, reader)) return;
        this.#clearPending();
      } else if (this.#pending !== undefined) {
        if (this.#filled < this.#expected) {
          offset = this.#fillPending(chunk, offset, this.#expected);
        }
        if (this.#filled < this.#expected || this.#header === undefined) {
          return; // packet is still incomplete
        }

        const buffer =
          this.#pending.length === this.#expected
            ? this.#pending
            : this.#pending.subarray(0, this.#expected);
        const reader = new DataReader(buffer);
        reader.pos = this.#headerSize;
        if (!this.#enqueuePacket(controller, this.#header, reader)) return;
        // The staging buffer now belongs to the enqueued packet and is not reused.
        this.#clearPending();
      }
    }

    if (offset >= chunk.length) return;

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
        const length = view.length - pos;
        this.#pending = new Uint8Array(maxFixedHeaderSize);
        this.#pending.set(view.subarray(pos));
        this.#pendingChunks = undefined;
        this.#filled = length;
        this.#expected = 0;
        this.#header = undefined;
        this.#headerSize = 0;
        return;
      }
      const headerSize = reader.pos - pos;
      const total = headerSize + fixedHeader.length;
      if (!this.#checkLength(controller, total)) {
        return;
      }
      if (reader.remainingSize < fixedHeader.length) {
        const firstPart = pos === 0 ? view : view.subarray(pos);
        const received = firstPart.byteLength;
        if (total > INITIAL_PACKET_CAPACITY) {
          this.#pendingChunks = [firstPart];
          this.#pending = undefined;
        } else {
          this.#pending = new Uint8Array(total);
          this.#pending.set(firstPart);
          this.#pendingChunks = undefined;
        }
        this.#filled = received;
        this.#expected = total;
        this.#header = fixedHeader;
        this.#headerSize = headerSize;
        return;
      }
      if (!this.#enqueuePacket(controller, fixedHeader, reader)) return;
    }
  }

  /**
   * Copies as many bytes as possible from the chunk into `#pending`, up to
   * `limit`. Returns the new offset into the chunk.
   */
  #fillPending(chunk: Uint8Array, offset: number, limit: number): number {
    const pending = this.#pending;
    if (pending === undefined) return offset;
    const need = Math.min(limit - this.#filled, chunk.length - offset);
    if (need <= 0) return offset;
    pending.set(chunk.subarray(offset, offset + need), this.#filled);
    this.#filled += need;
    return offset + need;
  }

  /** Fails the stream if the underlying transport closed mid-packet. */
  flush(controller: TransformStreamDefaultController<AllPacket>): void {
    if (this.#pending !== undefined || this.#pendingChunks !== undefined) {
      this.#fail(
        controller,
        new Error("Incomplete MQTT packet at the end of the stream"),
        DisconnectReasonCode.Malformed_Packet,
      );
    }
  }

  #clearPending(): void {
    this.#pending = undefined;
    this.#pendingChunks = undefined;
    this.#expected = 0;
    this.#filled = 0;
    this.#header = undefined;
    this.#headerSize = 0;
  }

  /** Staged bytes of an incomplete small/medium packet, including its fixed header. */
  #pending: Uint8Array | undefined;
  /** Staged chunks of an incomplete large (> INITIAL_PACKET_CAPACITY) packet. */
  #pendingChunks: Uint8Array[] | undefined;
  /** Bytes staged across {@link #pending} or {@link #pendingChunks}. */
  #filled = 0;
  /** Total packet size, or 0 while the fixed header is incomplete. */
  #expected = 0;
  #header: FixedHeader | undefined;
  #headerSize = 0;
}
