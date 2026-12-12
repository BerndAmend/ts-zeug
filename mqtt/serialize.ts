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
  asTopic,
  asTopicFilter,
  assertValidMqttString,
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

function checkReasonCode<T extends number>(
  packet: string,
  value: number,
  values: Record<string, T | string>,
): void {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0xff ||
    !Object.hasOwn(values, value) ||
    typeof values[value] !== "string"
  ) {
    throw new Error(`Invalid ${packet} reason code: ${value}`);
  }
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
    if (bin instanceof DataReader) {
      this.addArray(bin.asUint8Array());
    } else {
      this.addArray(bin);
    }
  }

  /**
   * Writes a UTF-8 string with a 16-bit length prefix.
   * @param str - String to write
   */
  addUTF8String(str: string) {
    if (str.length === 0) {
      // Common case for alias-only PUBLISH packets.
      this.ensureBufferSize(2);
      this.addUint16(0);
      return;
    }
    assertValidMqttString("string", str);
    const bytes = this.#encodeToScratch(str);
    if (bytes.byteLength > 65535) {
      throw new Error(
        `UTF-8 encoded string exceeds the 65535 byte limit: ${bytes.byteLength}`,
      );
    }
    this.ensureBufferSize(2 + bytes.byteLength);
    this.addUint16(bytes.byteLength);
    this.addArray(bytes);
  }

  /**
   * Encodes a string as UTF-8 without adding a length prefix.
   *
   * Short strings are encoded into a reusable scratch buffer. Long strings
   * (e.g. large PUBLISH payloads) are encoded into a fresh, exactly sized
   * buffer so the writer does not permanently retain several times the
   * payload size.
   */
  encodeString(str: string): Uint8Array {
    if (str.length <= 65_536) {
      return this.#encodeToScratch(str);
    }
    return this.#textEncoder.encode(str);
  }

  /**
   * Writes a raw UTF-8 string without length prefix.
   * @param str - String to write
   * @returns Number of bytes written
   */
  addString(str: string): number {
    const bytes = this.encodeString(str);
    this.addArray(bytes);
    return bytes.byteLength;
  }

  /** Encodes a string into the reusable scratch buffer. */
  #encodeToScratch(str: string): Uint8Array {
    const maxLength = str.length * 3;
    if (this.#scratch.length < maxLength) {
      this.#scratch = new Uint8Array(maxLength);
    }
    const { read, written } = this.#textEncoder.encodeInto(str, this.#scratch);
    if (read !== str.length) {
      throw new Error("Couldn't write the entire string");
    }
    return this.#scratch.subarray(0, written);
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
   * Finalizes the message by writing the fixed header and returning the complete packet.
   * @param type - Control packet type
   * @param flags - Packet flags (4 bits max)
   * @returns Complete MQTT packet as Uint8Array
   * @throws If flags exceed 4 bits or message exceeds maximum packet size
   */
  finalizeMessage(type: ControlPacketType, flags: number): Uint8Array {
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
    this.pos = start;
    this.addUint8((type << 4) | flags);
    this.addVariableByteInteger(size);
    this.pos = maxFixedHeaderSize;
    return this.bytes.slice(start, endPos);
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
  /** Reusable buffer for short strings (topics, property values, …). */
  #scratch = new Uint8Array(0);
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
    if (p?.session_expiry_interval !== undefined) {
      checkInteger(
        "session_expiry_interval",
        p.session_expiry_interval,
        0,
        0xffff_ffff,
      );
      tw.addUint8(Property.Session_Expiry_Interval);
      tw.addUint32(p.session_expiry_interval);
    }

    if (p?.receive_maximum !== undefined) {
      checkInteger("receive_maximum", p.receive_maximum, 1, 65535);
      tw.addUint8(Property.Receive_Maximum);
      tw.addUint16(p.receive_maximum);
    }

    if (p?.maximum_packet_size !== undefined) {
      checkInteger("maximum_packet_size", p.maximum_packet_size, 1, MAX_UINT32);
      tw.addUint8(Property.Maximum_Packet_Size);
      tw.addUint32(p.maximum_packet_size);
    }

    if (p?.topic_alias_maximum !== undefined) {
      checkInteger("topic_alias_maximum", p.topic_alias_maximum, 0, 65535);
      tw.addUint8(Property.Topic_Alias_Maximum);
      tw.addUint16(p.topic_alias_maximum);
    }

    if (p?.request_response_information) {
      tw.addUint8(Property.Request_Response_Information);
      tw.addUint8(1);
    }

    if (
      p?.request_problem_information !== undefined &&
      !p.request_problem_information
    ) {
      tw.addUint8(Property.Request_Problem_Information);
      tw.addUint8(0);
    }

    tw.addUserProperties(p?.user_properties);

    if (p?.authentication_method !== undefined) {
      tw.addUint8(Property.Authentication_Method);
      tw.addUTF8String(p.authentication_method);
    }

    if (p?.authentication_data !== undefined) {
      if (p.authentication_method === undefined) {
        throw new Error(
          "authentication data can only be set if the authentication method is set",
        );
      }
      tw.addUint8(Property.Authentication_Data);
      tw.addBinaryData(p.authentication_data);
    }
  });

  // 3.1.3 Payload https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901058

  w.addUTF8String(packet.client_id ?? "");

  if (packet.will) {
    w.addProperties(packet.will.properties, (tw: Writer, p) => {
      const willPfi = p?.payload_format_indicator;
      if (willPfi !== undefined) {
        checkInteger("payload_format_indicator", willPfi, 0, 1);
        tw.addUint8(Property.Payload_Format_Indicator);
        tw.addUint8(willPfi);
      } else if (typeof packet.will?.payload === "string") {
        tw.addUint8(Property.Payload_Format_Indicator);
        tw.addUint8(PayloadFormatIndicator.UTF8);
      }
      if (p?.message_expiry_interval !== undefined) {
        checkInteger(
          "message_expiry_interval",
          p.message_expiry_interval,
          0,
          0xffff_ffff,
        );
        tw.addUint8(Property.Message_Expiry_Interval);
        tw.addUint32(p.message_expiry_interval);
      }

      if (p?.content_type !== undefined) {
        tw.addUint8(Property.Content_Type);
        tw.addUTF8String(p.content_type);
      }

      if (p?.response_topic !== undefined) {
        tw.addUint8(Property.Response_Topic);
        tw.addUTF8String(asTopic(p.response_topic));
      }

      if (p?.correlation_data !== undefined) {
        tw.addUint8(Property.Correlation_Data);
        tw.addBinaryData(p.correlation_data);
      }

      if (p?.will_delay_interval !== undefined) {
        checkInteger(
          "will_delay_interval",
          p.will_delay_interval,
          0,
          0xffff_ffff,
        );
        tw.addUint8(Property.Will_Delay_Interval);
        tw.addUint32(p.will_delay_interval);
      }

      tw.addUserProperties(p?.user_properties);
    });

    w.addUTF8String(asTopic(packet.will.topic));
    if (packet.will.payload === undefined) {
      w.addUint16(0);
    } else if (typeof packet.will.payload === "string") {
      // 3.1.3.4 Will Payload is Binary Data; RFC 3629 UTF-8 payloads allow U+0000.
      w.addBinaryData(w.encodeString(packet.will.payload));
    } else {
      w.addBinaryData(packet.will.payload);
    }
  }

  if (packet.username !== undefined) {
    w.addUTF8String(packet.username);
  }

  if (packet.password !== undefined) {
    // MQTT defines the password as Binary Data. Strings are accepted and
    // encoded as raw UTF-8 bytes without MQTT string character restrictions.
    if (typeof packet.password === "string") {
      w.addBinaryData(w.encodeString(packet.password));
    } else {
      w.addBinaryData(packet.password);
    }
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
  if (
    packet.properties?.server_reference !== undefined &&
    packet.connect_reason_code !== ConnectReasonCode.Server_moved &&
    packet.connect_reason_code !== ConnectReasonCode.Use_another_server
  ) {
    throw new Error(
      "server_reference can only be set if the reason_code is Server_moved or Use_another_server",
    );
  }
  // 3.2.2.1 Connect Acknowledge Flags https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901077
  const connectReason = packet.connect_reason_code ?? ConnectReasonCode.Success;
  checkReasonCode("CONNACK", connectReason, ConnectReasonCode);
  // [MQTT-3.2.2-2] Session Present must be 0 for a non-success reason code.
  const sessionPresent =
    connectReason === ConnectReasonCode.Success &&
    (packet.session_present ?? false);
  w.addUint8(sessionPresent ? 1 : 0);
  w.addUint8(connectReason);

  w.addProperties(packet.properties, (tw: Writer, p) => {
    if (p?.session_expiry_interval !== undefined) {
      checkInteger(
        "session_expiry_interval",
        p.session_expiry_interval,
        0,
        0xffff_ffff,
      );
      tw.addUint8(Property.Session_Expiry_Interval);
      tw.addUint32(p.session_expiry_interval);
    }

    if (p?.receive_maximum !== undefined) {
      checkInteger("receive_maximum", p.receive_maximum, 1, 65535);
      tw.addUint8(Property.Receive_Maximum);
      tw.addUint16(p.receive_maximum);
    }

    if (p?.maximum_QoS !== undefined) {
      checkInteger("maximum_QoS", p.maximum_QoS, 0, 1);
      tw.addUint8(Property.Maximum_QoS);
      tw.addUint8(p.maximum_QoS);
    }

    if (p?.retain_available !== undefined) {
      tw.addUint8(Property.Retain_Available);
      tw.addUint8(p.retain_available ? 1 : 0);
    }

    if (p?.maximum_packet_size !== undefined) {
      checkInteger("maximum_packet_size", p.maximum_packet_size, 1, MAX_UINT32);
      tw.addUint8(Property.Maximum_Packet_Size);
      tw.addUint32(p.maximum_packet_size);
    }

    if (p?.assigned_client_id !== undefined) {
      tw.addUint8(Property.Assigned_Client_Identifier);
      tw.addUTF8String(p.assigned_client_id);
    }

    if (p?.topic_alias_maximum !== undefined) {
      checkInteger("topic_alias_maximum", p.topic_alias_maximum, 0, 65535);
      tw.addUint8(Property.Topic_Alias_Maximum);
      tw.addUint16(p.topic_alias_maximum);
    }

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

    if (p?.server_keep_alive !== undefined) {
      checkInteger("server_keep_alive", p.server_keep_alive, 0, 65535);
      tw.addUint8(Property.Server_Keep_Alive);
      tw.addUint16(p.server_keep_alive);
    }

    if (p?.response_information !== undefined) {
      tw.addUint8(Property.Response_Information);
      tw.addUTF8String(p.response_information);
    }

    if (p?.server_reference !== undefined) {
      tw.addUint8(Property.Server_Reference);
      tw.addUTF8String(p.server_reference);
    }

    if (p?.authentication_method !== undefined) {
      tw.addUint8(Property.Authentication_Method);
      tw.addUTF8String(p.authentication_method);
    }

    if (p?.authentication_data !== undefined) {
      if (p.authentication_method === undefined) {
        throw new Error(
          "authentication data can only be set if the authentication method is set",
        );
      }
      tw.addUint8(Property.Authentication_Data);
      tw.addBinaryData(p.authentication_data);
    }
  });

  return w.finalizeMessage(ControlPacketType.ConnAck, 0);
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
  } else {
    asTopic(effectiveTopic);
  }
  w.addUTF8String(effectiveTopic);

  if (packet.packet_identifier !== undefined) {
    if (qos === QoS.At_most_once_delivery) {
      throw new Error("packet_identifier can only be set for QoS !== 0");
    }
    checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
    w.addUint16(packet.packet_identifier);
  } else {
    if (qos !== QoS.At_most_once_delivery) {
      throw new Error("packet_identifier are required for QoS !== 0");
    }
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
      const pfi = p?.payload_format_indicator;
      if (pfi !== undefined) {
        checkInteger("payload_format_indicator", pfi, 0, 1);
        tw.addUint8(Property.Payload_Format_Indicator);
        tw.addUint8(pfi);
      } else if (typeof packet.payload === "string") {
        tw.addUint8(Property.Payload_Format_Indicator);
        tw.addUint8(PayloadFormatIndicator.UTF8);
      }
      if (p?.message_expiry_interval !== undefined) {
        checkInteger(
          "message_expiry_interval",
          p.message_expiry_interval,
          0,
          0xffff_ffff,
        );
        tw.addUint8(Property.Message_Expiry_Interval);
        tw.addUint32(p.message_expiry_interval);
      }

      if (p?.content_type !== undefined) {
        tw.addUint8(Property.Content_Type);
        tw.addUTF8String(p.content_type);
      }

      if (p?.response_topic !== undefined) {
        tw.addUint8(Property.Response_Topic);
        tw.addUTF8String(asTopic(p.response_topic));
      }

      if (p?.correlation_data !== undefined) {
        tw.addUint8(Property.Correlation_Data);
        tw.addBinaryData(p.correlation_data);
      }

      if (p?.subscription_identifier !== undefined) {
        for (const subscription of p.subscription_identifier) {
          if (subscription === 0) {
            throw new Error("Subscription Identifier must not be 0");
          }
          tw.addUint8(Property.Subscription_Identifier);
          tw.addVariableByteInteger(subscription);
        }
      }

      const alias = overrides?.topic_alias ?? p?.topic_alias;
      if (alias !== undefined) {
        if (alias === 0) {
          throw new Error("Topic Alias must not be 0");
        }
        checkInteger("topic_alias", alias, 1, 65535);
        tw.addUint8(Property.Topic_Alias);
        tw.addUint16(alias);
      }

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
    return w.finalizeMessage(ControlPacketType.Publish, flags);
  }
  if (typeof packet.payload === "string") {
    // Encode once. For large payloads, append the encoded bytes directly so
    // the writer buffer does not grow to (and retain) several times the
    // payload size.
    const bytes = w.encodeString(packet.payload);
    if (bytes.byteLength < 256) {
      w.addArray(bytes);
      return w.finalizeMessage(ControlPacketType.Publish, flags);
    }
    return w.finalizeMessageWithPayload(
      ControlPacketType.Publish,
      flags,
      bytes,
    );
  }
  const payload =
    packet.payload instanceof DataReader
      ? packet.payload.asUint8Array()
      : packet.payload;
  if (payload.byteLength < 256) {
    // For small payloads the single copy from the writer buffer is faster.
    w.addArray(payload);
    return w.finalizeMessage(ControlPacketType.Publish, flags);
  }
  return w.finalizeMessageWithPayload(
    ControlPacketType.Publish,
    flags,
    payload,
  );
}

/**
 * 3.4 Serializes a PUBACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901121}
 */
export function serializePubAckPacket(
  packet: MakeSerializePacketType<PubAckPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);
  const reasonCode = packet.reason_code ?? PubAckReasonCode.Success;
  checkReasonCode("PUBACK", reasonCode, PubAckReasonCode);
  if (
    reasonCode !== PubAckReasonCode.Success ||
    packet.properties !== undefined
  ) {
    w.addUint8(reasonCode);
    w.addProperties(packet.properties, (tw, p) => {
      tw.addReasonString(p?.reason_string);
      tw.addUserProperties(p?.user_properties);
    });
  }
  return w.finalizeMessage(ControlPacketType.PubAck, 0);
}

/**
 * 3.5 Serializes a PUBREC packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800421}
 */
export function serializePubRecPacket(
  packet: MakeSerializePacketType<PubRecPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);
  const reasonCode = packet.reason_code ?? PubRecReasonCode.Success;
  checkReasonCode("PUBREC", reasonCode, PubRecReasonCode);
  if (
    reasonCode !== PubRecReasonCode.Success ||
    packet.properties !== undefined
  ) {
    w.addUint8(reasonCode);
    w.addProperties(packet.properties, (tw, p) => {
      tw.addReasonString(p?.reason_string);
      tw.addUserProperties(p?.user_properties);
    });
  }
  return w.finalizeMessage(ControlPacketType.PubRec, 0);
}

/**
 * 3.6 Serializes a PUBREL packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800426}
 */
export function serializePubRelPacket(
  packet: MakeSerializePacketType<PubRelPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);
  const reasonCode = packet.reason_code ?? PubRelReasonCode.Success;
  checkReasonCode("PUBREL", reasonCode, PubRelReasonCode);
  if (
    reasonCode !== PubRelReasonCode.Success ||
    packet.properties !== undefined
  ) {
    w.addUint8(reasonCode);
    w.addProperties(packet.properties, (tw, p) => {
      tw.addReasonString(p?.reason_string);
      tw.addUserProperties(p?.user_properties);
    });
  }
  return w.finalizeMessage(ControlPacketType.PubRel, 0b0010);
}

/**
 * 3.7 Serializes a PUBCOMP packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc511988628}
 */
export function serializePubCompPacket(
  packet: MakeSerializePacketType<PubCompPacket>,
  w: Writer,
): Uint8Array {
  w.beginMessage();
  checkInteger("packet_identifier", packet.packet_identifier, 1, 65535);
  w.addUint16(packet.packet_identifier);
  const reasonCode = packet.reason_code ?? PubCompReasonCode.Success;
  checkReasonCode("PUBCOMP", reasonCode, PubCompReasonCode);
  if (
    reasonCode !== PubCompReasonCode.Success ||
    packet.properties !== undefined
  ) {
    w.addUint8(reasonCode);
    w.addProperties(packet.properties, (tw, p) => {
      tw.addReasonString(p?.reason_string);
      tw.addUserProperties(p?.user_properties);
    });
  }
  return w.finalizeMessage(ControlPacketType.PubComp, 0);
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
      if (p.subscription_identifier <= 0) {
        throw new Error("Subscription Identifier must be greater than 0");
      }
      checkInteger(
        "subscription_identifier",
        p.subscription_identifier,
        1,
        268_435_455,
      );
      tw.addUint8(Property.Subscription_Identifier);
      tw.addVariableByteInteger(p.subscription_identifier);
    }

    tw.addUserProperties(p?.user_properties);
  });

  for (const s of packet.subscriptions) {
    const topicFilter = asTopicFilter(s.topic);
    w.addUTF8String(topicFilter);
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
    checkReasonCode("SUBACK", reasonCode, SubAckReasonCode);
    w.addUint8(reasonCode);
  }

  return w.finalizeMessage(ControlPacketType.SubAck, 0);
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
    w.addUTF8String(asTopicFilter(f));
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
    checkReasonCode("UNSUBACK", reasonCode, UnsubAckReasonCode);
    w.addUint8(reasonCode);
  }

  return w.finalizeMessage(ControlPacketType.UnsubAck, 0);
}

/**
 * 3.12 Pre-serialized PINGREQ packet for efficient reuse.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901195}
 */
export const PingReqMessage: Uint8Array = /* @__PURE__ */ (() => {
  const writer = new Writer({
    bufferSize: 5,
    automaticallyExtendBuffer: false,
  });
  return writer.finalizeMessage(ControlPacketType.PingReq, 0);
})();

/**
 * 3.13 Pre-serialized PINGRESP packet for efficient reuse.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800459}
 */
export const PingRespMessage: Uint8Array = /* @__PURE__ */ (() => {
  const writer = new Writer({
    bufferSize: 5,
    automaticallyExtendBuffer: false,
  });
  return writer.finalizeMessage(ControlPacketType.PingResp, 0);
})();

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
  checkReasonCode("DISCONNECT", reason_code, DisconnectReasonCode);
  if (
    reason_code === DisconnectReasonCode.Normal_disconnection &&
    packet.properties === undefined
  ) {
    return w.finalizeMessage(ControlPacketType.Disconnect, 0);
  }

  if (
    packet.properties?.server_reference !== undefined &&
    reason_code !== DisconnectReasonCode.Server_moved &&
    reason_code !== DisconnectReasonCode.Use_another_server
  ) {
    throw new Error(
      "server_reference can only be set if the reason_code is Server_moved or Use_another_server",
    );
  }
  w.addUint8(reason_code);
  w.addProperties(packet.properties, (tw: Writer, p) => {
    if (p?.session_expiry_interval !== undefined) {
      checkInteger(
        "session_expiry_interval",
        p.session_expiry_interval,
        0,
        0xffff_ffff,
      );
      tw.addUint8(Property.Session_Expiry_Interval);
      tw.addUint32(p.session_expiry_interval);
    }

    tw.addReasonString(p?.reason_string);
    tw.addUserProperties(p?.user_properties);

    if (p?.server_reference !== undefined) {
      tw.addUint8(Property.Server_Reference);
      tw.addUTF8String(p.server_reference);
    }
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
  checkReasonCode("AUTH", reason_code, AuthReasonCode);
  if (
    reason_code === AuthReasonCode.Success &&
    packet.properties === undefined
  ) {
    return w.finalizeMessage(ControlPacketType.Auth, 0);
  }

  w.addUint8(reason_code);
  w.addProperties(packet.properties, (tw: Writer, p) => {
    if (p?.authentication_method !== undefined) {
      tw.addUint8(Property.Authentication_Method);
      tw.addUTF8String(p.authentication_method);
    }

    if (p?.authentication_data !== undefined) {
      if (p.authentication_method === undefined) {
        throw new Error(
          "authentication data can only be set if the authentication method is set",
        );
      }
      tw.addUint8(Property.Authentication_Data);
      tw.addBinaryData(p.authentication_data);
    }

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
      if (w.maximumPacketSize < PingReqMessage.byteLength) {
        throw new PacketSizeExceededError(
          PingReqMessage.byteLength,
          w.maximumPacketSize,
        );
      }
      return PingReqMessage.slice();
    case ControlPacketType.PingResp:
      if (w.maximumPacketSize < PingRespMessage.byteLength) {
        throw new PacketSizeExceededError(
          PingRespMessage.byteLength,
          w.maximumPacketSize,
        );
      }
      return PingRespMessage.slice();
    case ControlPacketType.Disconnect:
      return serializeDisconnectPacket(packet, w);
    case ControlPacketType.Auth:
      return serializeAuthPacket(packet, w);
    default:
      throw new Error(
        `Cannot serialize unknown control packet type ${String((packet as { type: unknown }).type)}`,
      );
  }
}
