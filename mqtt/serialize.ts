/**
 * MQTT 5.0 packet serialization utilities.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import { DataReader, DataWriter } from "../helper/mod.ts";
import {
  type AllPacket,
  assertValidMqttString,
  asTopic,
  asTopicFilter,
  type AuthPacket,
  AuthReasonCode,
  type ConnAckPacket,
  type ConnectPacket,
  ConnectReasonCode,
  ControlPacketType,
  type DisconnectPacket,
  DisconnectReasonCode,
  maxFixedHeaderSize,
  PayloadFormatIndicator,
  Property,
  type PubAckPacket,
  PubAckReasonCode,
  type PubCompPacket,
  PubCompReasonCode,
  type PublishPacket,
  type PubRecPacket,
  PubRecReasonCode,
  type PubRelPacket,
  PubRelReasonCode,
  QoS,
  RetainHandling,
  type SubAckPacket,
  SubAckReasonCode,
  type SubscribePacket,
  type Topic,
  type UnsubAckPacket,
  UnsubAckReasonCode,
  type UnsubscribePacket,
  type UserProperty,
} from "./packets.ts";

/** Maximum MQTT 5.0 Variable Byte Integer / Remaining Length (4 bytes). */
const MAX_REMAINING_LENGTH = 268_435_455;
/** Maximum total MQTT 5.0 Control Packet size: 1 + 4 + 268,435,455 bytes. */
const MAX_MQTT_PACKET_SIZE = maxFixedHeaderSize + MAX_REMAINING_LENGTH;
/** Maximum MQTT 5.0 Four Byte Integer value. */
const MAX_UINT32 = 0xffff_ffff;

/**
 * Thrown when a serialized MQTT packet exceeds the configured
 * `maximum_packet_size` of the {@link Writer}.
 */
export class PacketSizeExceededError extends Error {
  constructor(totalSize: number, maximumPacketSize: number) {
    super(
      `Message size is too large: ${totalSize} bytes, the maximum_packet_size is set to ${maximumPacketSize} bytes`,
    );
    this.name = "PacketSizeExceededError";
  }
}

/**
 * Throws unless `value` is an integer in the inclusive range [min, max].
 * MQTT encodes many fields with fixed-width integers and JavaScript's
 * DataView setters silently wrap out-of-range values, so explicit checks are
 * required to avoid emitting malformed packets.
 */
function checkInteger(
  name: string,
  value: number,
  min: number,
  max: number,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `Invalid ${name}: ${value}, must be an integer between ${min} and ${max}`,
    );
  }
}

declare const __reasonEnum: unique symbol;
type ReasonCodeTable<T extends number> = Uint8Array & {
  readonly [__reasonEnum]?: T;
};

function buildReasonCodeTable<T extends number>(
  values: Record<string, T | string>,
): ReasonCodeTable<T> {
  const table = new Uint8Array(256);
  for (const v of Object.values(values)) {
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xff) {
      table[v] = 1;
    }
  }
  return table;
}

const CONNECT_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(ConnectReasonCode);
const PUBACK_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(PubAckReasonCode);
const PUBREC_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(PubRecReasonCode);
const PUBREL_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(PubRelReasonCode);
const PUBCOMP_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(PubCompReasonCode);
const SUBACK_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(SubAckReasonCode);
const UNSUBACK_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(UnsubAckReasonCode);
const DISCONNECT_REASON_CODES =
  /* @__PURE__ */ buildReasonCodeTable(DisconnectReasonCode);
const AUTH_REASON_CODES = /* @__PURE__ */ buildReasonCodeTable(AuthReasonCode);

function checkReasonCode(
  packet: string,
  value: number,
  table: Uint8Array,
): void {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0xff ||
    table[value] !== 1
  ) {
    throw new Error(`Invalid ${packet} reason code: ${value}`);
  }
}

function utf8ByteLength(input: string): number {
  let bytes = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * MQTT packet writer extending DataWriter with MQTT-specific encoding methods.
 * Handles variable byte integers, UTF-8 strings, properties, and message framing.
 */
export class Writer extends DataWriter {
  /**
   * Creates a new Writer instance.
   * @param options - Configuration options
   * @param options.bufferSize - Initial buffer size in bytes (default: 2048)
   * @param options.automaticallyExtendBuffer - Whether to grow buffer automatically (default: true)
   */
  constructor(options?: {
    bufferSize?: number;
    automaticallyExtendBuffer?: boolean;
  }) {
    super({
      bufferSize: options?.bufferSize ?? 2048,
      automaticallyExtendBuffer: options?.automaticallyExtendBuffer ?? true,
    });
    this.pos = maxFixedHeaderSize;
  }

  /**
   * Calculates the byte length of a variable byte integer.
   * @param n - The integer to measure
   * @returns Length in bytes (1-4)
   */
  lengthVariableByteInteger(n: number): number {
    if (n < 128) {
      return 1;
    }
    if (n < 16_384) {
      return 2;
    }
    if (n < 2_097_152) {
      return 3;
    }
    return 4;
  }

  /**
   * Writes a variable byte integer per MQTT spec section 1.5.5.
   * @param num - Integer value (0 to 268,435,455)
   */
  addVariableByteInteger(num: number) {
    checkInteger("variable byte integer", num, 0, MAX_REMAINING_LENGTH);
    while (num >= 128) {
      this.addUint8((num & 0x7f) | 0x80);
      num >>>= 7;
    }
    this.addUint8(num);
  }

  /**
   * Writes binary data with a 16-bit length prefix.
   * @param bin - Binary data to write
   * @throws If data exceeds 65535 bytes
   */
  addBinaryData(bin: DataReader | Uint8Array) {
    if (bin.byteLength > 65535) {
      throw new Error(`data limit is 65535 got ${bin.byteLength}`);
    }
    this.addUint16(bin.byteLength);
    this.addArray(bin instanceof DataReader ? bin.asUint8Array() : bin);
  }

  /**
   * Writes a UTF-8 string with a 16-bit length prefix.
   * @param str - String to write
   */
  addUTF8String(str: string) {
    this.#writeUTF8String(str, true);
  }

  /**
   * Writes an already-validated MQTT UTF-8 string (e.g. from {@link asTopic} or
   * {@link asTopicFilter}) with a 16-bit length prefix, skipping redundant
   * MQTT string validation.
   * @internal
   */
  addValidatedUTF8String(str: string) {
    this.#writeUTF8String(str, false);
  }

  #writeUTF8String(str: string, validate: boolean): void {
    const len = str.length;
    if (len === 0) {
      // Common case for alias-only PUBLISH packets.
      this.addUint16(0);
      return;
    }
    if (validate) {
      assertValidMqttString("string", str);
    }
    const maxBytes = Math.min(len * 3, 65535);
    this.ensureBufferSize(2 + maxBytes);
    const pos = this.pos;
    const bytes = this.bytes;
    if (pos + 2 > bytes.length) {
      throw new RangeError("Not enough space in buffer for UTF-8 string");
    }
    const { read, written } = this.#textEncoder.encodeInto(
      str,
      bytes.subarray(pos + 2),
    );
    if (read !== len) {
      throw new RangeError("Not enough space in buffer for UTF-8 string");
    }
    if (written > 65535) {
      throw new Error(
        `Invalid string: UTF-8 encoded length exceeds 65535 bytes input '${str.slice(
          0,
          64,
        )}…'`,
      );
    }
    bytes[pos] = written >>> 8;
    bytes[pos + 1] = written & 0xff;
    this.pos = pos + 2 + written;
  }

  /**
   * Encodes a string as UTF-8 without adding a length prefix.
   * Always returns an independent `Uint8Array`.
   */
  encodeString(str: string): Uint8Array {
    return this.#textEncoder.encode(str);
  }

  /**
   * Writes a raw UTF-8 string without length prefix.
   * @param str - String to write
   * @returns Number of bytes written
   */
  addString(str: string): number {
    const len = str.length;
    if (len === 0) {
      return 0;
    }
    const maxBytes = len > 4096 ? utf8ByteLength(str) : len * 3;
    this.ensureBufferSize(maxBytes);
    const pos = this.pos;
    const { read, written } = this.#textEncoder.encodeInto(
      str,
      this.bytes.subarray(pos),
    );
    if (read !== len) {
      throw new RangeError("Not enough space in buffer for string");
    }
    this.pos = pos + written;
    return written;
  }

  /**
   * Writes a reason string property if defined.
   * @param s - Optional reason string
   */
  addReasonString(s?: string) {
    if (s === undefined) {
      return;
    }
    this.addUint8(Property.Reason_String);
    this.addUTF8String(s);
  }

  /**
   * Writes user properties if defined.
   * @param prop - Optional array of user properties
   */
  addUserProperties(prop?: UserProperty[]) {
    if (prop === undefined) {
      return;
    }
    for (const { key, value } of prop) {
      this.addUint8(Property.User_Property);
      this.addUTF8String(key);
      this.addUTF8String(value);
    }
  }

  /**
   * Writes properties using a callback function.
   * @param prop - Properties to serialize
   * @param f - Callback function to serialize properties
   */
  addProperties<T>(
    prop: T | undefined,
    f: (tw: Writer, p: T | undefined) => void,
  ) {
    const lengthPosition = this.pos;
    // Most property sections need only one length byte and can stay in place.
    this.addUint8(0);
    const propertyStart = this.pos;
    try {
      f(this, prop);
      const length = this.pos - propertyStart;
      checkInteger("property length", length, 0, MAX_REMAINING_LENGTH);
      const extraBytes = this.lengthVariableByteInteger(length) - 1;
      if (extraBytes > 0) {
        this.ensureBufferSize(extraBytes);
        if (this.pos + extraBytes > this.bytes.length) {
          throw new RangeError("Not enough space for the property length");
        }
        this.bytes.copyWithin(
          propertyStart + extraBytes,
          propertyStart,
          this.pos,
        );
      }
      const end = this.pos + extraBytes;
      this.pos = lengthPosition;
      this.addVariableByteInteger(length);
      this.pos = end;
    } catch (error) {
      this.pos = lengthPosition;
      throw error;
    }
  }

  /** Resets the writer position to begin a new message. */
  beginMessage() {
    this.pos = maxFixedHeaderSize;
  }

  /**
   * Finalizes the message by writing the fixed header and returning a view into
   * the writer's internal buffer. The returned view is only valid until this
   * {@link Writer} is reused.
   * @param type - Control packet type
   * @param flags - Packet flags (4 bits max)
   * @returns View of the complete MQTT packet backed by the writer's buffer
   * @throws If flags exceed 4 bits or message exceeds maximum packet size
   */
  finalizeMessageView(type: ControlPacketType, flags: number): Uint8Array {
    checkInteger("flags", flags, 0, 0xf);
    const endPos = this.pos;
    const size = endPos - maxFixedHeaderSize;

    if (size > MAX_REMAINING_LENGTH) {
      throw new PacketSizeExceededError(
        size + maxFixedHeaderSize,
        this.#maximumPacketSize,
      );
    }

    // maximum_packet_size is the total number of bytes in the Control Packet,
    // including the fixed header (1 byte type/flags + remaining length bytes).
    const lengthSize = this.lengthVariableByteInteger(size);
    const totalSize = size + 1 + lengthSize;
    if (totalSize > this.#maximumPacketSize) {
      throw new PacketSizeExceededError(totalSize, this.#maximumPacketSize);
    }

    const start = maxFixedHeaderSize - 1 - lengthSize;
    const bytes = this.bytes;
    if (endPos > bytes.length) {
      throw new RangeError("Offset is outside the bounds of the buffer");
    }
    let offset = start;
    bytes[offset++] = (type << 4) | flags;
    let remaining = size;
    while (remaining >= 128) {
      bytes[offset++] = (remaining & 0x7f) | 0x80;
      remaining >>>= 7;
    }
    bytes[offset] = remaining;
    this.pos = maxFixedHeaderSize;
    return bytes.subarray(start, endPos);
  }

  /**
   * Finalizes the message by writing the fixed header and returning the complete packet.
   * @param type - Control packet type
   * @param flags - Packet flags (4 bits max)
   * @returns Complete MQTT packet as Uint8Array
   * @throws If flags exceed 4 bits or message exceeds maximum packet size
   */
  finalizeMessage(type: ControlPacketType, flags: number): Uint8Array {
    return this.finalizeMessageView(type, flags).slice();
  }

  /**
   * Finalizes a message whose payload is appended from an external buffer.
   * The writer buffer must contain the reserved fixed header gap and the
   * variable header. Unlike {@link finalizeMessage} this avoids copying the
   * payload into the writer buffer first, so large PUBLISH packets are copied
   * only once.
   */
  finalizeMessageWithPayload(
    type: ControlPacketType,
    flags: number,
    payload: Uint8Array,
  ): Uint8Array {
    checkInteger("flags", flags, 0, 0xf);
    const prefixEnd = this.pos;
    const prefixLength = prefixEnd - maxFixedHeaderSize;
    const size = prefixLength + payload.byteLength;
    if (size > MAX_REMAINING_LENGTH) {
      throw new PacketSizeExceededError(
        size + maxFixedHeaderSize,
        this.#maximumPacketSize,
      );
    }
    const lengthSize = this.lengthVariableByteInteger(size);
    const totalSize = 1 + lengthSize + size;
    if (totalSize > this.#maximumPacketSize) {
      throw new PacketSizeExceededError(totalSize, this.#maximumPacketSize);
    }

    const result = new Uint8Array(totalSize);
    result[0] = (type << 4) | flags;
    let remaining = size;
    let offset = 1;
    while (remaining >= 128) {
      result[offset++] = (remaining & 0x7f) | 0x80;
      remaining >>>= 7;
    }
    result[offset++] = remaining;
    result.set(this.bytes.subarray(maxFixedHeaderSize, prefixEnd), offset);
    result.set(payload, offset + prefixLength);
    this.pos = maxFixedHeaderSize;
    return result;
  }

  /** Gets the maximum allowed packet size. */
  get maximumPacketSize(): number {
    return this.#maximumPacketSize;
  }

  /**
   * Sets the maximum allowed packet size.
   * @param value - Maximum size in bytes (0 or undefined = protocol max, 1..4,294,967,295 clamped to 268,435,460)
   * @throws If value is out of range
   */
  set maximumPacketSize(value: number | undefined) {
    if (value === 0 || value === undefined) {
      this.#maximumPacketSize = MAX_MQTT_PACKET_SIZE;
      return;
    }
    if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
      throw new Error(
        `Invalid maximum packet size: ${value}, must be between 0 and ${MAX_UINT32}`,
      );
    }
    this.#maximumPacketSize = Math.min(value, MAX_MQTT_PACKET_SIZE);
  }

  #textEncoder = new TextEncoder();
  #maximumPacketSize = MAX_MQTT_PACKET_SIZE;
}

/**
 * Helper type to omit the packet type field, making it optional.
 * @template T - The packet type
 */
export type OmitPacketType<T extends { type: ControlPacketType }> = Omit<
  T,
  "type"
> & {
  type?: T["type"];
};

/**
 * Makes a packet type readonly with an optional type field.
 * Used for serialize function parameters.
 * @template T - The packet type
 */
export type MakeSerializePacketType<T extends { type: ControlPacketType }> =
  Readonly<OmitPacketType<T>>;

function writeUint16Property(
  tw: Writer,
  prop: Property,
  name: string,
  value: number | undefined,
  min = 0,
): void {
  if (value === undefined) return;
  checkInteger(name, value, min, 65535);
  tw.addUint8(prop);
  tw.addUint16(value);
}

function writeUint32Property(
  tw: Writer,
  prop: Property,
  name: string,
  value: number | undefined,
  min = 0,
): void {
  if (value === undefined) return;
  checkInteger(name, value, min, MAX_UINT32);
  tw.addUint8(prop);
  tw.addUint32(value);
}

function writeStringProperty(
  tw: Writer,
  prop: Property,
  value: string | undefined,
): void {
  if (value === undefined) return;
  tw.addUint8(prop);
  tw.addUTF8String(value);
}

function writeAuthProperties(
  tw: Writer,
  p?: {
    authentication_method?: string;
    authentication_data?: DataReader | Uint8Array;
  },
): void {
  writeStringProperty(
    tw,
    Property.Authentication_Method,
    p?.authentication_method,
  );
  if (p?.authentication_data !== undefined) {
    if (p.authentication_method === undefined) {
      throw new Error(
        "authentication data can only be set if the authentication method is set",
      );
    }
    tw.addUint8(Property.Authentication_Data);
    tw.addBinaryData(p.authentication_data);
  }
}

function writeMessageProperties(
  tw: Writer,
  p:
    | {
        payload_format_indicator?: PayloadFormatIndicator;
        message_expiry_interval?: number;
        content_type?: string;
        response_topic?: Topic;
        correlation_data?: DataReader | Uint8Array;
      }
    | undefined,
  isStringPayload: boolean,
): void {
  const pfi = p?.payload_format_indicator;
  if (pfi !== undefined) {
    checkInteger("payload_format_indicator", pfi, 0, 1);
    tw.addUint8(Property.Payload_Format_Indicator);
    tw.addUint8(pfi);
  } else if (isStringPayload) {
    tw.addUint8(Property.Payload_Format_Indicator);
    tw.addUint8(PayloadFormatIndicator.UTF8);
  }
  writeUint32Property(
    tw,
    Property.Message_Expiry_Interval,
    "message_expiry_interval",
    p?.message_expiry_interval,
  );
  writeStringProperty(tw, Property.Content_Type, p?.content_type);
  if (p?.response_topic !== undefined) {
    tw.addUint8(Property.Response_Topic);
    tw.addValidatedUTF8String(asTopic(p.response_topic));
  }
  if (p?.correlation_data !== undefined) {
    tw.addUint8(Property.Correlation_Data);
    tw.addBinaryData(p.correlation_data);
  }
}

function writeBinaryOrString(
  w: Writer,
  value: DataReader | Uint8Array | string,
): void {
  if (typeof value !== "string") {
    w.addBinaryData(value);
    return;
  }
  const len = value.length;
  if (len === 0) {
    w.addUint16(0);
    return;
  }
  if (len > 21_845) {
    const byteLen = utf8ByteLength(value);
    if (byteLen > 65535) {
      throw new Error(`data limit is 65535 got ${byteLen}`);
    }
  }
  const lengthPos = w.pos;
  w.addUint16(0);
  const written = w.addString(value);
  const endPos = w.pos;
  w.pos = lengthPos;
  w.addUint16(written);
  w.pos = endPos;
}

function assertServerReferenceAllowed(
  serverReference: string | undefined,
  allowed: boolean,
): void {
  if (serverReference !== undefined && !allowed) {
    throw new Error(
      "server_reference can only be set if the reason_code is Server_moved or Use_another_server",
    );
  }
}

function serializePubResponsePacket<T extends number>(
  type: ControlPacketType,
  flags: number,
  name: string,
  reasonCodes: ReasonCodeTable<T>,
  packet: {
    readonly packet_identifier: number;
    readonly reason_code?: T;
    readonly properties?: {
      reason_string?: string;
      user_properties?: UserProperty[];
    };
  },
  w: Writer,
): Uint8Array {
  w.beginMessage();
  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);
  const reasonCode = packet.reason_code ?? (0 as T);
  checkReasonCode(name, reasonCode, reasonCodes);
  if (reasonCode !== 0 || packet.properties !== undefined) {
    w.addUint8(reasonCode);
    w.addProperties(packet.properties, (tw, p) => {
      tw.addReasonString(p?.reason_string);
      tw.addUserProperties(p?.user_properties);
    });
  }
  return w.finalizeMessage(type, flags);
}

function serializeAckListPacket<T extends number>(
  type: ControlPacketType,
  name: string,
  reasonCodes: ReasonCodeTable<T>,
  packet: {
    readonly packet_identifier: number;
    readonly reason_codes: readonly T[];
    readonly properties?: {
      reason_string?: string;
      user_properties?: UserProperty[];
    };
  },
  w: Writer,
): Uint8Array {
  w.beginMessage();
  if (packet.reason_codes.length === 0) {
    throw new Error("reason_codes cannot be empty");
  }
  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);

  w.addProperties(packet.properties, (tw: Writer, p) => {
    tw.addReasonString(p?.reason_string);
    tw.addUserProperties(p?.user_properties);
  });

  for (const reasonCode of packet.reason_codes) {
    checkReasonCode(name, reasonCode, reasonCodes);
    w.addUint8(reasonCode);
  }

  return w.finalizeMessage(type, 0);
}

/**
 * 3.1 Serializes a CONNECT packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901033}
 */
export function serializeConnectPacket(
  packet: MakeSerializePacketType<ConnectPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  w.addUTF8String(packet.protocol_name ?? "MQTT");
  w.addUint8(packet.protocol_version ?? 5);

  const willQos = packet.will?.qos ?? QoS.At_most_once_delivery;
  checkInteger("Will QoS", willQos, 0, 2);

  const connectFlags =
    (packet.username !== undefined ? 0b1000_0000 : 0) |
    (packet.password !== undefined ? 0b0100_0000 : 0) |
    (packet.will?.retain ? 0b0010_0000 : 0) |
    (willQos << 3) |
    (packet.will !== undefined ? 0b0000_0100 : 0) |
    (packet.clean_start === undefined || packet.clean_start ? 0b0000_0010 : 0);
  w.addUint8(connectFlags);
  const keepalive = packet.keepalive ?? 0;
  checkInteger("keepalive", keepalive, 0, 65535);
  w.addUint16(keepalive);

  w.addProperties(packet.properties, (tw: Writer, p) => {
    writeUint32Property(
      tw,
      Property.Session_Expiry_Interval,
      "session_expiry_interval",
      p?.session_expiry_interval,
    );
    writeUint16Property(
      tw,
      Property.Receive_Maximum,
      "receive_maximum",
      p?.receive_maximum,
      1,
    );
    writeUint32Property(
      tw,
      Property.Maximum_Packet_Size,
      "maximum_packet_size",
      p?.maximum_packet_size,
      1,
    );
    writeUint16Property(
      tw,
      Property.Topic_Alias_Maximum,
      "topic_alias_maximum",
      p?.topic_alias_maximum,
    );

    if (p?.request_response_information) {
      tw.addUint8(Property.Request_Response_Information);
      tw.addUint8(1);
    }

    if (p?.request_problem_information === false) {
      tw.addUint8(Property.Request_Problem_Information);
      tw.addUint8(0);
    }

    tw.addUserProperties(p?.user_properties);
    writeAuthProperties(tw, p);
  });

  // 3.1.3 Payload https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901058

  w.addUTF8String(packet.client_id ?? "");

  if (packet.will) {
    w.addProperties(packet.will.properties, (tw: Writer, p) => {
      writeMessageProperties(tw, p, typeof packet.will?.payload === "string");
      writeUint32Property(
        tw,
        Property.Will_Delay_Interval,
        "will_delay_interval",
        p?.will_delay_interval,
      );
      tw.addUserProperties(p?.user_properties);
    });

    w.addValidatedUTF8String(asTopic(packet.will.topic));
    if (packet.will.payload === undefined) {
      w.addUint16(0);
    } else {
      // 3.1.3.4 Will Payload is Binary Data; RFC 3629 UTF-8 payloads allow U+0000.
      writeBinaryOrString(w, packet.will.payload);
    }
  }

  if (packet.username !== undefined) {
    w.addUTF8String(packet.username);
  }

  if (packet.password !== undefined) {
    // MQTT defines the password as Binary Data. Strings are accepted and
    // encoded as raw UTF-8 bytes without MQTT string character restrictions.
    writeBinaryOrString(w, packet.password);
  }

  return w.finalizeMessage(ControlPacketType.Connect, 0);
}

/**
 * 3.2 Serializes a CONNACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901074}
 */
export function serializeConnAckPacket(
  packet: MakeSerializePacketType<ConnAckPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  assertServerReferenceAllowed(
    packet.properties?.server_reference,
    packet.connect_reason_code === ConnectReasonCode.Server_moved ||
      packet.connect_reason_code === ConnectReasonCode.Use_another_server,
  );
  // 3.2.2.1 Connect Acknowledge Flags https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901077
  const connectReason = packet.connect_reason_code ?? ConnectReasonCode.Success;
  checkReasonCode("CONNACK", connectReason, CONNECT_REASON_CODES);
  // [MQTT-3.2.2-2] Session Present must be 0 for a non-success reason code.
  const sessionPresent =
    connectReason === ConnectReasonCode.Success &&
    (packet.session_present ?? false);
  w.addUint8(sessionPresent ? 1 : 0);
  w.addUint8(connectReason);

  w.addProperties(packet.properties, (tw: Writer, p) => {
    writeUint32Property(
      tw,
      Property.Session_Expiry_Interval,
      "session_expiry_interval",
      p?.session_expiry_interval,
    );
    writeUint16Property(
      tw,
      Property.Receive_Maximum,
      "receive_maximum",
      p?.receive_maximum,
      1,
    );

    if (p?.maximum_QoS !== undefined) {
      checkInteger("maximum_QoS", p.maximum_QoS, 0, 1);
      tw.addUint8(Property.Maximum_QoS);
      tw.addUint8(p.maximum_QoS);
    }

    if (p?.retain_available !== undefined) {
      tw.addUint8(Property.Retain_Available);
      tw.addUint8(p.retain_available ? 1 : 0);
    }

    writeUint32Property(
      tw,
      Property.Maximum_Packet_Size,
      "maximum_packet_size",
      p?.maximum_packet_size,
      1,
    );
    writeStringProperty(
      tw,
      Property.Assigned_Client_Identifier,
      p?.assigned_client_id,
    );
    writeUint16Property(
      tw,
      Property.Topic_Alias_Maximum,
      "topic_alias_maximum",
      p?.topic_alias_maximum,
    );

    tw.addReasonString(p?.reason_string);
    tw.addUserProperties(p?.user_properties);

    if (p?.wildcard_subscription_available === false) {
      tw.addUint8(Property.Wildcard_Subscription_Available);
      tw.addUint8(0);
    }

    if (p?.subscription_identifiers_available === false) {
      tw.addUint8(Property.Subscription_Identifier_Available);
      tw.addUint8(0);
    }

    if (p?.shared_subscription_available === false) {
      tw.addUint8(Property.Shared_Subscription_Available);
      tw.addUint8(0);
    }

    writeUint16Property(
      tw,
      Property.Server_Keep_Alive,
      "server_keep_alive",
      p?.server_keep_alive,
    );
    writeStringProperty(
      tw,
      Property.Response_Information,
      p?.response_information,
    );
    writeStringProperty(tw, Property.Server_Reference, p?.server_reference);
    writeAuthProperties(tw, p);
  });

  return w.finalizeMessage(ControlPacketType.ConnAck, 0);
}

function serializePublishPacketInternal(
  packet: MakeSerializePacketType<PublishPacket>,
  w: Writer,
  overrides:
    | {
        topic?: Topic | "";
        topic_alias?: number;
      }
    | undefined,
  asView: boolean,
): Uint8Array {
  w.beginMessage();
  const qos = packet.qos ?? QoS.At_most_once_delivery;
  checkInteger("QoS", qos, 0, 2);

  const effectiveTopic = overrides?.topic ?? packet.topic;
  const effectiveAlias =
    overrides?.topic_alias ?? packet.properties?.topic_alias;
  if (effectiveTopic === "") {
    if (effectiveAlias === undefined) {
      throw new Error(
        "Invalid PUBLISH: topic cannot be empty unless topic_alias is set",
      );
    }
    w.addUint16(0);
  } else {
    asTopic(effectiveTopic);
    w.addValidatedUTF8String(effectiveTopic);
  }

  if (packet.packet_identifier !== undefined) {
    if (qos === QoS.At_most_once_delivery) {
      throw new Error("packet_identifier can only be set for QoS !== 0");
    }
    checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
    w.addUint16(packet.packet_identifier);
  } else if (qos !== QoS.At_most_once_delivery) {
    throw new Error("packet_identifier are required for QoS !== 0");
  }

  if (
    packet.properties === undefined &&
    typeof packet.payload !== "string" &&
    overrides?.topic_alias === undefined
  ) {
    // Fast path: no explicit properties, no implicit payload format indicator
    // and no topic alias override. The property section is a single zero
    // length byte.
    w.addUint8(0);
  } else {
    w.addProperties(packet.properties, (tw: Writer, p) => {
      writeMessageProperties(tw, p, typeof packet.payload === "string");

      if (p?.subscription_identifier !== undefined) {
        for (const subscription of p.subscription_identifier) {
          if (subscription === 0) {
            throw new Error("Subscription Identifier must not be 0");
          }
          tw.addUint8(Property.Subscription_Identifier);
          tw.addVariableByteInteger(subscription);
        }
      }

      writeUint16Property(
        tw,
        Property.Topic_Alias,
        "topic_alias",
        overrides?.topic_alias ?? p?.topic_alias,
        1,
      );
      tw.addUserProperties(p?.user_properties);
    });
  }

  // [MQTT-3.3.1-2] The DUP flag must be 0 for all QoS 0 messages.
  if (qos === QoS.At_most_once_delivery && packet.dup) {
    throw new Error("DUP must not be set when QoS is 0");
  }
  const flags =
    (packet.dup ? 0b1000 : 0) | (qos << 1) | (packet.retain ? 0b0001 : 0);

  if (packet.payload === undefined) {
    return asView
      ? w.finalizeMessageView(ControlPacketType.Publish, flags)
      : w.finalizeMessage(ControlPacketType.Publish, flags);
  }
  if (typeof packet.payload === "string") {
    if (packet.payload.length <= 1024) {
      // Encode small/medium string payloads directly into the writer buffer
      // via encodeInto without a temporary Uint8Array.
      w.addString(packet.payload);
      return asView
        ? w.finalizeMessageView(ControlPacketType.Publish, flags)
        : w.finalizeMessage(ControlPacketType.Publish, flags);
    }
    return w.finalizeMessageWithPayload(
      ControlPacketType.Publish,
      flags,
      w.encodeString(packet.payload),
    );
  }
  const payload =
    packet.payload instanceof DataReader
      ? packet.payload.asUint8Array()
      : packet.payload;
  if (payload.byteLength < 256) {
    // For small payloads the single copy from the writer buffer is faster.
    w.addArray(payload);
    return asView
      ? w.finalizeMessageView(ControlPacketType.Publish, flags)
      : w.finalizeMessage(ControlPacketType.Publish, flags);
  }
  // For large payloads, append directly so the writer buffer does not grow to
  // (and retain) several times the payload size.
  return w.finalizeMessageWithPayload(
    ControlPacketType.Publish,
    flags,
    payload,
  );
}

/**
 * 3.3 Serializes a PUBLISH packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901100}
 */
export function serializePublishPacket(
  packet: MakeSerializePacketType<PublishPacket>,
  w: Writer,
  overrides?: {
    topic?: Topic | "";
    topic_alias?: number;
  },
): Uint8Array {
  return serializePublishPacketInternal(packet, w, overrides, false);
}

/**
 * 3.3 Serializes a PUBLISH packet, returning a view into the writer's internal
 * buffer for small/medium packets (valid only until `w` is reused).
 * Large payloads still allocate an owned buffer so the writer does not retain
 * an oversized internal buffer.
 * @see {@link serializePublishPacket}
 */
export function serializePublishPacketView(
  packet: MakeSerializePacketType<PublishPacket>,
  w: Writer,
  overrides?: {
    topic?: Topic | "";
    topic_alias?: number;
  },
): Uint8Array {
  return serializePublishPacketInternal(packet, w, overrides, true);
}

/**
 * 3.4 Serializes a PUBACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901121}
 */
export function serializePubAckPacket(
  packet: MakeSerializePacketType<PubAckPacket>,
  w: Writer,
): Uint8Array {
  return serializePubResponsePacket(
    ControlPacketType.PubAck,
    0,
    "PUBACK",
    PUBACK_REASON_CODES,
    packet,
    w,
  );
}

/**
 * 3.5 Serializes a PUBREC packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800421}
 */
export function serializePubRecPacket(
  packet: MakeSerializePacketType<PubRecPacket>,
  w: Writer,
): Uint8Array {
  return serializePubResponsePacket(
    ControlPacketType.PubRec,
    0,
    "PUBREC",
    PUBREC_REASON_CODES,
    packet,
    w,
  );
}

/**
 * 3.6 Serializes a PUBREL packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800426}
 */
export function serializePubRelPacket(
  packet: MakeSerializePacketType<PubRelPacket>,
  w: Writer,
): Uint8Array {
  return serializePubResponsePacket(
    ControlPacketType.PubRel,
    0b0010,
    "PUBREL",
    PUBREL_REASON_CODES,
    packet,
    w,
  );
}

/**
 * 3.7 Serializes a PUBCOMP packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc511988628}
 */
export function serializePubCompPacket(
  packet: MakeSerializePacketType<PubCompPacket>,
  w: Writer,
): Uint8Array {
  return serializePubResponsePacket(
    ControlPacketType.PubComp,
    0,
    "PUBCOMP",
    PUBCOMP_REASON_CODES,
    packet,
    w,
  );
}

/**
 * 3.8 Serializes a SUBSCRIBE packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901161}
 */
export function serializeSubscribePacket(
  packet: MakeSerializePacketType<SubscribePacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  if (packet.subscriptions.length === 0) {
    throw new Error("Empty subscriptions are not allowed");
  }

  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);

  w.addProperties(packet.properties, (tw: Writer, p) => {
    if (p?.subscription_identifier !== undefined) {
      checkInteger(
        "subscription_identifier",
        p.subscription_identifier,
        1,
        MAX_REMAINING_LENGTH,
      );
      tw.addUint8(Property.Subscription_Identifier);
      tw.addVariableByteInteger(p.subscription_identifier);
    }

    tw.addUserProperties(p?.user_properties);
  });

  for (const s of packet.subscriptions) {
    const topicFilter = asTopicFilter(s.topic);
    w.addValidatedUTF8String(topicFilter);
    // [MQTT-3.8.3-4] No Local is a Protocol Error on shared subscriptions.
    if (s.no_local && topicFilter.startsWith("$share/")) {
      throw new Error("no_local must not be set for a shared subscription");
    }
    const subQos = s.qos ?? QoS.At_most_once_delivery;
    checkInteger("QoS", subQos, 0, 2);
    const retainHandling =
      s.retain_handling ??
      RetainHandling.Send_retained_messages_at_the_time_of_the_subscribe;
    checkInteger("retain handling", retainHandling, 0, 2);
    const flag =
      subQos |
      (s.no_local ? 0b100 : 0) |
      (s.retain_as_published ? 0b1000 : 0) |
      (retainHandling << 4);
    w.addUint8(flag);
  }

  return w.finalizeMessage(ControlPacketType.Subscribe, 0b10);
}

/**
 * 3.9 Serializes a SUBACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901171}
 */
export function serializeSubAckPacket(
  packet: MakeSerializePacketType<SubAckPacket>,
  w: Writer,
): Uint8Array {
  return serializeAckListPacket(
    ControlPacketType.SubAck,
    "SUBACK",
    SUBACK_REASON_CODES,
    packet,
    w,
  );
}

/**
 * 3.10 Serializes an UNSUBSCRIBE packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901179}
 */
export function serializeUnsubscribePacket(
  packet: MakeSerializePacketType<UnsubscribePacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);

  w.addProperties(packet.properties, (tw: Writer, p) => {
    tw.addUserProperties(p?.user_properties);
  });

  if (packet.topic_filters.length === 0) {
    throw new Error("Empty subscriptions are not allowed");
  }

  for (const f of packet.topic_filters) {
    w.addValidatedUTF8String(asTopicFilter(f));
  }

  return w.finalizeMessage(ControlPacketType.Unsubscribe, 0b0010);
}

/**
 * 3.11 Serializes an UNSUBACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901187}
 */
export function serializeUnsubAckPacket(
  packet: MakeSerializePacketType<UnsubAckPacket>,
  w: Writer,
): Uint8Array {
  return serializeAckListPacket(
    ControlPacketType.UnsubAck,
    "UNSUBACK",
    UNSUBACK_REASON_CODES,
    packet,
    w,
  );
}

/**
 * 3.12 Pre-serialized PINGREQ packet for efficient reuse.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901195}
 */
export const PingReqMessage: Uint8Array = /* @__PURE__ */ Uint8Array.of(
  ControlPacketType.PingReq << 4,
  0,
);

/**
 * 3.13 Pre-serialized PINGRESP packet for efficient reuse.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800459}
 */
export const PingRespMessage: Uint8Array = /* @__PURE__ */ Uint8Array.of(
  ControlPacketType.PingResp << 4,
  0,
);

/**
 * 3.14 Serializes a DISCONNECT packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901205}
 */
export function serializeDisconnectPacket(
  packet: MakeSerializePacketType<DisconnectPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  const reason_code =
    packet.reason_code ?? DisconnectReasonCode.Normal_disconnection;
  checkReasonCode("DISCONNECT", reason_code, DISCONNECT_REASON_CODES);
  if (
    reason_code === DisconnectReasonCode.Normal_disconnection &&
    packet.properties === undefined
  ) {
    return w.finalizeMessage(ControlPacketType.Disconnect, 0);
  }

  assertServerReferenceAllowed(
    packet.properties?.server_reference,
    reason_code === DisconnectReasonCode.Server_moved ||
      reason_code === DisconnectReasonCode.Use_another_server,
  );
  w.addUint8(reason_code);
  w.addProperties(packet.properties, (tw: Writer, p) => {
    writeUint32Property(
      tw,
      Property.Session_Expiry_Interval,
      "session_expiry_interval",
      p?.session_expiry_interval,
    );
    tw.addReasonString(p?.reason_string);
    tw.addUserProperties(p?.user_properties);
    writeStringProperty(tw, Property.Server_Reference, p?.server_reference);
  });
  return w.finalizeMessage(ControlPacketType.Disconnect, 0);
}

/**
 * 3.15 Serializes an AUTH packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901217}
 */
export function serializeAuthPacket(
  packet: MakeSerializePacketType<AuthPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  const reason_code = packet.reason_code ?? AuthReasonCode.Success;
  checkReasonCode("AUTH", reason_code, AUTH_REASON_CODES);
  if (
    reason_code === AuthReasonCode.Success &&
    packet.properties === undefined
  ) {
    return w.finalizeMessage(ControlPacketType.Auth, 0);
  }

  w.addUint8(reason_code);
  w.addProperties(packet.properties, (tw: Writer, p) => {
    writeAuthProperties(tw, p);
    tw.addReasonString(p?.reason_string);
    tw.addUserProperties(p?.user_properties);
  });
  return w.finalizeMessage(ControlPacketType.Auth, 0);
}

/**
 * Serializes any MQTT packet to binary format.
 * @param packet - The packet to serialize
 * @param w - The Writer instance to use
 * @returns The serialized packet as Uint8Array
 */
export function serialize(packet: AllPacket, w: Writer): Uint8Array {
  switch (packet.type) {
    case ControlPacketType.Connect:
      return serializeConnectPacket(packet, w);
    case ControlPacketType.ConnAck:
      return serializeConnAckPacket(packet, w);
    case ControlPacketType.Publish:
      return serializePublishPacket(packet, w);
    case ControlPacketType.PubAck:
      return serializePubAckPacket(packet, w);
    case ControlPacketType.PubRec:
      return serializePubRecPacket(packet, w);
    case ControlPacketType.PubRel:
      return serializePubRelPacket(packet, w);
    case ControlPacketType.PubComp:
      return serializePubCompPacket(packet, w);
    case ControlPacketType.Subscribe:
      return serializeSubscribePacket(packet, w);
    case ControlPacketType.SubAck:
      return serializeSubAckPacket(packet, w);
    case ControlPacketType.Unsubscribe:
      return serializeUnsubscribePacket(packet, w);
    case ControlPacketType.UnsubAck:
      return serializeUnsubAckPacket(packet, w);
    case ControlPacketType.PingReq:
    case ControlPacketType.PingResp: {
      const msg =
        packet.type === ControlPacketType.PingReq
          ? PingReqMessage
          : PingRespMessage;
      if (w.maximumPacketSize < msg.byteLength) {
        throw new PacketSizeExceededError(msg.byteLength, w.maximumPacketSize);
      }
      return msg.slice();
    }
    case ControlPacketType.Disconnect:
      return serializeDisconnectPacket(packet, w);
    case ControlPacketType.Auth:
      return serializeAuthPacket(packet, w);
    default:
      throw new Error(
        `Cannot serialize unknown control packet type ${String(
          (packet as { type: unknown }).type,
        )}`,
      );
  }
}
