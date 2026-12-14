/**
 * MQTT 5.0 packet deserialization utilities.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import { type DataReader, IncompleteDataError } from "../helper/mod.ts";
import {
  type AllPacket,
  type AllProperties,
  asTopic,
  asTopicFilter,
  type AuthPacket,
  AuthReasonCode,
  type ClientID,
  type ConnAckPacket,
  type ConnectPacket,
  ConnectReasonCode,
  ControlPacketType,
  type DisconnectPacket,
  DisconnectReasonCode,
  type FixedHeader,
  MqttProtocolError,
  type PacketIdentifier,
  PayloadFormatIndicator,
  Property,
  PubAckReasonCode,
  PubCompReasonCode,
  type PublishPacket,
  PubRecReasonCode,
  PubRelReasonCode,
  QoS,
  RetainHandling,
  type Seconds,
  SubAckReasonCode,
  type SubscribePacket,
  type Topic,
  type TopicFilter,
  UnsubAckReasonCode,
  type UnsubscribePacket,
  type UserProperty,
} from "./packets.ts";

declare const __byteEnum: unique symbol;
type ByteLookup<T extends number> = Uint8Array & {
  readonly [__byteEnum]?: T;
};

function buildByteLookup<T extends number>(
  values: Record<string, T | string>,
): ByteLookup<T> {
  const table = new Uint8Array(256);
  for (const v of Object.values(values)) {
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xff) {
      table[v] = 1;
    }
  }
  return table;
}

function lookupByteEnum<T extends number>(
  table: ByteLookup<T>,
  value: number,
): T | undefined {
  return table[value] === 1 ? (value as T) : undefined;
}

const CONTROL_PACKET_TYPES = /* @__PURE__ */ buildByteLookup(ControlPacketType);
const RETAIN_HANDLING_VALUES = /* @__PURE__ */ buildByteLookup(RetainHandling);
const VALID_PROPERTIES = /* @__PURE__ */ buildByteLookup(Property);
const CONNECT_REASON_CODES = /* @__PURE__ */ buildByteLookup(ConnectReasonCode);
const PUBACK_REASON_CODES = /* @__PURE__ */ buildByteLookup(PubAckReasonCode);
const PUBREC_REASON_CODES = /* @__PURE__ */ buildByteLookup(PubRecReasonCode);
const PUBREL_REASON_CODES = /* @__PURE__ */ buildByteLookup(PubRelReasonCode);
const PUBCOMP_REASON_CODES = /* @__PURE__ */ buildByteLookup(PubCompReasonCode);
const SUBACK_REASON_CODES = /* @__PURE__ */ buildByteLookup(SubAckReasonCode);
const UNSUBACK_REASON_CODES =
  /* @__PURE__ */ buildByteLookup(UnsubAckReasonCode);
const DISCONNECT_REASON_CODES =
  /* @__PURE__ */ buildByteLookup(DisconnectReasonCode);
const AUTH_REASON_CODES = /* @__PURE__ */ buildByteLookup(AuthReasonCode);

function ensureRemaining(
  reader: DataReader,
  needed: number,
  end: number,
): void {
  const remaining = end - reader.pos;
  if (needed > remaining) {
    throw new IncompleteDataError(
      `length (${needed}) exceeds the remaining size of the buffer (${remaining})`,
    );
  }
}

function readUint8Bounded(reader: DataReader, end: number): number {
  if (reader.pos >= end) {
    throw new IncompleteDataError(
      `length (1) exceeds the remaining size of the buffer (0)`,
    );
  }
  return reader.getUint8();
}

function readUint16Bounded(reader: DataReader, end: number): number {
  if (reader.pos + 2 > end) {
    throw new IncompleteDataError(
      `length (2) exceeds the remaining size of the buffer (${end - reader.pos})`,
    );
  }
  return reader.getUint16();
}

function readUint32Bounded(reader: DataReader, end: number): number {
  if (reader.pos + 4 > end) {
    throw new IncompleteDataError(
      `length (4) exceeds the remaining size of the buffer (${end - reader.pos})`,
    );
  }
  return reader.getUint32();
}

function readVariableByteInteger(reader: DataReader, end: number): number;
function readVariableByteInteger(
  reader: DataReader,
  end: number,
  gracefullyHandleIncompleteNumbers?: boolean,
): number | undefined;

function readVariableByteInteger(
  reader: DataReader,
  end: number,
  gracefullyHandleIncompleteNumbers?: boolean,
): number | undefined {
  let multiplier = 1;
  let value = 0;

  // A Variable Byte Integer has at most four bytes. Checking the
  // continuation bit of the fourth byte is essential: waiting for a fifth
  // byte would make a malformed header indistinguishable from an incomplete
  // one, and streaming consumers could then wait forever.
  for (let byteIndex = 0; byteIndex < 4; byteIndex++) {
    if (reader.pos >= end) {
      if (gracefullyHandleIncompleteNumbers) {
        return undefined;
      }
      throw new IncompleteDataError(
        `length (1) exceeds the remaining size of the buffer (0)`,
      );
    }
    const encodedByte = reader.getUint8();

    value += (encodedByte & 127) * multiplier;

    if ((encodedByte & 128) === 0) {
      // [MQTT-1.5.5-1] The encoding must use the minimum number of bytes.
      if (byteIndex > 0 && (encodedByte & 127) === 0) {
        throw new Error("Malformed Variable Byte Integer");
      }
      return value;
    }

    multiplier *= 128;
  }

  throw new Error("Malformed Variable Byte Integer");
}

function assertFlags(
  fixedHeader: FixedHeader,
  expected: number,
  packetName: string,
): void {
  if (fixedHeader.flags !== expected) {
    throw new Error(
      `Invalid flags for ${packetName} packet: ${fixedHeader.flags}, expected ${
        expected === 0 ? "0" : `0b${expected.toString(2).padStart(4, "0")}`
      }`,
    );
  }
}

function assertAuthProperties(
  props: AllProperties | undefined,
  packetName: string,
): void {
  if (
    props?.authentication_data !== undefined &&
    props.authentication_method === undefined
  ) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      `${packetName} Authentication Data requires an Authentication Method`,
    );
  }
}

function readBooleanProperty(
  r: DataReader,
  end: number,
  name: string,
): boolean {
  const value = readUint8Bounded(r, end);
  if (value > 1) {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  return value !== 0;
}

function readReasonCode<T extends number>(
  reader: DataReader,
  end: number,
  table: ByteLookup<T>,
  packet: string,
): T {
  const value = readUint8Bounded(reader, end);
  if (table[value] !== 1) {
    throw new Error(`Invalid ${packet} reason code: 0x${value.toString(16)}`);
  }
  return value as T;
}

/**
 * Options for how to deserialize PUBLISH packet payloads.
 */
export enum PublishDeserializeOptions {
  PayloadFormatIndicator,
  DataReader,
  UTF8String,
  Uint8Array,
}

const QOS_VALUES: readonly [QoS, QoS, QoS, QoS] = [
  QoS.At_most_once_delivery,
  QoS.At_least_once_delivery,
  QoS.Exactly_once_delivery,
  QoS.Reserved,
];

function decodeQoS(twoBitValue: number): QoS {
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- 2-bit mask guarantees 0..3.
  return QOS_VALUES[twoBitValue & 0b11]!;
}

/**
 * 2.1.1 Reads the MQTT fixed header from a reader.
 * @param reader - The data reader
 * @returns The parsed fixed header, or undefined if incomplete
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901021}
 */
export function readFixedHeader(reader: DataReader): FixedHeader | undefined {
  if (!reader.hasMoreData) return undefined;
  const start = reader.pos;
  const d = reader.getUint8();
  const type = lookupByteEnum(CONTROL_PACKET_TYPES, d >> 4);
  if (type === undefined || type === ControlPacketType.Reserved) {
    reader.pos = start;
    throw new Error(`Unknown control packet type: ${d >> 4}`);
  }
  const len = readVariableByteInteger(reader, reader.byteLength, true);
  if (len === undefined) {
    // Restore the reader so callers can retry once more data is available.
    reader.pos = start;
    return undefined;
  }
  return {
    type,
    flags: d & 0x0f,
    length: len,
  };
}

function readUTF8String(reader: DataReader, end: number): string {
  const lenStart = reader.pos;
  const len = readUint16Bounded(reader, end);
  if (len === 0) {
    return "";
  }
  ensureRemaining(reader, len, end);
  const str = reader.getUTF8String(len);
  // [MQTT-1.5.4-2] A UTF-8 Encoded String MUST NOT include an encoding of the
  // null character U+0000.
  if (str.includes("\u0000")) {
    reader.pos = lenStart;
    throw new Error("Invalid MQTT UTF-8 string: cannot contain U+0000");
  }
  return str;
}

/**
 * Reads the CONNECT password field. MQTT defines it as Binary Data; valid
 * UTF-8 without NUL bytes is returned as a string (unless `options` requests
 * `PublishDeserializeOptions.Uint8Array`), and arbitrary binary data is returned as a `Uint8Array`.
 */
function readPassword(
  reader: DataReader,
  end: number,
  options?: PublishDeserializeOptions,
): string | Uint8Array {
  const len = readUint16Bounded(reader, end);
  ensureRemaining(reader, len, end);
  const pos = reader.pos;
  const data = reader.getUint8Array(len);
  if (options === PublishDeserializeOptions.Uint8Array || data.includes(0)) {
    return data.slice();
  }
  try {
    reader.pos = pos;
    return reader.getUTF8String(len);
  } catch {
    reader.pos = pos + len;
    return data.slice();
  }
}

/**
 * Reads a Packet Identifier (2 byte integer). Per MQTT 5.0 [MQTT-2.2.1-2] a
 * Packet Identifier of 0 is a Protocol Error.
 */
function readPacketIdentifier(
  reader: DataReader,
  end: number,
): PacketIdentifier {
  const identifier = readUint16Bounded(reader, end);
  if (identifier === 0) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "Invalid Packet Identifier: must not be 0",
    );
  }
  return identifier as PacketIdentifier;
}

function readBinaryData(
  reader: DataReader,
  end: number,
  options?: PublishDeserializeOptions,
): Uint8Array | DataReader {
  const len = readUint16Bounded(reader, end);
  ensureRemaining(reader, len, end);
  if (options === PublishDeserializeOptions.Uint8Array) {
    return reader.getUint8Array(len);
  }
  return reader.getDataReader(len);
}

type PropertyMask = readonly [low: number, high: number];

function propertyMask(...properties: Property[]): PropertyMask {
  let low = 0;
  let high = 0;
  for (const prop of properties) {
    const id: number = prop;
    if (id < 0x20) {
      low |= 1 << id;
    } else {
      high |= 1 << (id - 0x20);
    }
  }
  return [low, high];
}

const ConnectProperties = /* @__PURE__ */ propertyMask(
  Property.Session_Expiry_Interval,
  Property.Receive_Maximum,
  Property.Maximum_Packet_Size,
  Property.Topic_Alias_Maximum,
  Property.Request_Response_Information,
  Property.Request_Problem_Information,
  Property.User_Property,
  Property.Authentication_Method,
  Property.Authentication_Data,
);

const WillProperties = /* @__PURE__ */ propertyMask(
  Property.Will_Delay_Interval,
  Property.Payload_Format_Indicator,
  Property.Message_Expiry_Interval,
  Property.Content_Type,
  Property.Response_Topic,
  Property.Correlation_Data,
  Property.User_Property,
);

const ConnAckProperties = /* @__PURE__ */ propertyMask(
  Property.Session_Expiry_Interval,
  Property.Receive_Maximum,
  Property.Maximum_QoS,
  Property.Retain_Available,
  Property.Maximum_Packet_Size,
  Property.Assigned_Client_Identifier,
  Property.Topic_Alias_Maximum,
  Property.Reason_String,
  Property.User_Property,
  Property.Wildcard_Subscription_Available,
  Property.Subscription_Identifier_Available,
  Property.Shared_Subscription_Available,
  Property.Server_Keep_Alive,
  Property.Response_Information,
  Property.Server_Reference,
  Property.Authentication_Method,
  Property.Authentication_Data,
);

const PublishProperties = /* @__PURE__ */ propertyMask(
  Property.Payload_Format_Indicator,
  Property.Message_Expiry_Interval,
  Property.Topic_Alias,
  Property.Response_Topic,
  Property.Correlation_Data,
  Property.User_Property,
  Property.Subscription_Identifier,
  Property.Content_Type,
);

const AckProperties = /* @__PURE__ */ propertyMask(
  Property.Reason_String,
  Property.User_Property,
);

const SubscribeProperties = /* @__PURE__ */ propertyMask(
  Property.Subscription_Identifier,
  Property.User_Property,
);

const UnsubscribeProperties = /* @__PURE__ */ propertyMask(
  Property.User_Property,
);

const DisconnectProperties = /* @__PURE__ */ propertyMask(
  Property.Session_Expiry_Interval,
  Property.Reason_String,
  Property.User_Property,
  Property.Server_Reference,
);

const AuthProperties = /* @__PURE__ */ propertyMask(
  Property.Authentication_Method,
  Property.Authentication_Data,
  Property.Reason_String,
  Property.User_Property,
);

/**
 * Reads the properties from a reader.
 * https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc464547805
 * @param reader - The data reader
 * @param end - Exclusive end offset of the enclosing packet
 * @param options - How to decode binary property values
 * @param allowed - Bitmask of property identifiers allowed in this packet context
 * @param required - Whether the Property Length field must be present
 * @returns The parsed properties, or undefined if no properties are present
 */
function readProperties(
  reader: DataReader,
  end: number,
  options?: PublishDeserializeOptions,
  allowed?: PropertyMask,
  required = false,
): AllProperties | undefined {
  if (reader.pos >= end) {
    if (required) {
      throw new Error("Missing Property Length");
    }
    return undefined;
  }

  const length = readVariableByteInteger(reader, end);

  if (length === 0) {
    return undefined;
  }

  ensureRemaining(reader, length, end);
  const propsEnd = reader.pos + length;
  const ret: AllProperties = {};
  // All MQTT 5.0 property identifiers are below 0x2b, so a pair of 32-bit
  // masks is enough for allowed-set and duplicate detection without a Set.
  let seenLow = 0;
  let seenHigh = 0;

  while (reader.pos < propsEnd) {
    const idValue = readUint8Bounded(reader, propsEnd);
    const id = lookupByteEnum(VALID_PROPERTIES, idValue);
    if (id === undefined) {
      throw new Error(`Unknown property identifier: 0x${idValue.toString(16)}`);
    }
    // [MQTT-2.2.2-1] A property MUST NOT appear more than once, except for
    // the User Property (0x26) and (in PUBLISH) the Subscription Identifier (0x0b).
    const bit = 1 << (idValue & 0x1f);
    if (idValue < 0x20) {
      if (allowed !== undefined && (allowed[0] & bit) === 0) {
        throw new Error(
          `Property 0x${idValue.toString(16)} is not allowed in this packet`,
        );
      }
      if (id !== Property.Subscription_Identifier) {
        if ((seenLow & bit) !== 0) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Duplicate property identifier: 0x${idValue.toString(16)}`,
          );
        }
        seenLow |= bit;
      }
    } else {
      if (allowed !== undefined && (allowed[1] & bit) === 0) {
        throw new Error(
          `Property 0x${idValue.toString(16)} is not allowed in this packet`,
        );
      }
      if (id !== Property.User_Property) {
        if ((seenHigh & bit) !== 0) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Duplicate property identifier: 0x${idValue.toString(16)}`,
          );
        }
        seenHigh |= bit;
      }
    }
    switch (id) {
      case Property.Payload_Format_Indicator: {
        const value = readUint8Bounded(reader, propsEnd);
        if (value !== 0 && value !== 1) {
          throw new Error(`Invalid Payload Format Indicator: ${value}`);
        }
        ret.payload_format_indicator =
          value === 0
            ? PayloadFormatIndicator.Binary
            : PayloadFormatIndicator.UTF8;
        break;
      }
      case Property.Message_Expiry_Interval:
        ret.message_expiry_interval = readUint32Bounded(
          reader,
          propsEnd,
        ) as Seconds;
        break;
      case Property.Content_Type:
        ret.content_type = readUTF8String(reader, propsEnd);
        break;
      case Property.Response_Topic:
        ret.response_topic = asTopic(readUTF8String(reader, propsEnd));
        break;
      case Property.Correlation_Data:
        ret.correlation_data = readBinaryData(reader, propsEnd, options);
        break;
      case Property.Subscription_Identifier: {
        const subscriptionIdentifier = readVariableByteInteger(
          reader,
          propsEnd,
        );
        if (subscriptionIdentifier === 0) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "Subscription Identifier must not be 0",
          );
        }
        ret.subscription_identifier ??= [];
        ret.subscription_identifier.push(subscriptionIdentifier);
        break;
      }
      case Property.Session_Expiry_Interval:
        ret.session_expiry_interval = readUint32Bounded(
          reader,
          propsEnd,
        ) as Seconds;
        break;
      case Property.Assigned_Client_Identifier:
        ret.assigned_client_id = readUTF8String(reader, propsEnd) as ClientID; // mosquitto sends as client ids that contain more characters than required by the mqtt spec
        break;
      case Property.Server_Keep_Alive:
        ret.server_keep_alive = readUint16Bounded(reader, propsEnd) as Seconds;
        break;
      case Property.Authentication_Method:
        ret.authentication_method = readUTF8String(reader, propsEnd);
        break;
      case Property.Authentication_Data:
        ret.authentication_data = readBinaryData(reader, propsEnd);
        break;
      case Property.Request_Problem_Information:
        ret.request_problem_information = readBooleanProperty(
          reader,
          propsEnd,
          "Request Problem Information",
        );
        break;
      case Property.Will_Delay_Interval:
        ret.will_delay_interval = readUint32Bounded(
          reader,
          propsEnd,
        ) as Seconds;
        break;
      case Property.Request_Response_Information:
        ret.request_response_information = readBooleanProperty(
          reader,
          propsEnd,
          "Request Response Information",
        );
        break;
      case Property.Response_Information:
        ret.response_information = readUTF8String(reader, propsEnd);
        break;
      case Property.Server_Reference:
        ret.server_reference = readUTF8String(reader, propsEnd);
        break;
      case Property.Reason_String:
        ret.reason_string = readUTF8String(reader, propsEnd);
        break;
      case Property.Receive_Maximum: {
        const value = readUint16Bounded(reader, propsEnd);
        if (value === 0) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "Receive Maximum must not be 0",
          );
        }
        ret.receive_maximum = value;
        break;
      }
      case Property.Topic_Alias_Maximum:
        ret.topic_alias_maximum = readUint16Bounded(reader, propsEnd);
        break;
      case Property.Topic_Alias: {
        const value = readUint16Bounded(reader, propsEnd);
        if (value === 0) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Topic_Alias_invalid,
            "Topic Alias must not be 0",
          );
        }
        ret.topic_alias = value;
        break;
      }
      case Property.Maximum_QoS: {
        const value = readUint8Bounded(reader, propsEnd);
        if (value === 2) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Invalid Maximum QoS: ${value}`,
          );
        }
        if (value > 1) {
          throw new Error(`Invalid Maximum QoS: ${value}`);
        }
        ret.maximum_QoS =
          value === 0 ? QoS.At_most_once_delivery : QoS.At_least_once_delivery;
        break;
      }
      case Property.Retain_Available:
        ret.retain_available = readBooleanProperty(
          reader,
          propsEnd,
          "Retain Available",
        );
        break;
      case Property.User_Property:
        ret.user_properties ??= [];
        ret.user_properties.push({
          key: readUTF8String(reader, propsEnd),
          value: readUTF8String(reader, propsEnd),
        });
        break;
      case Property.Maximum_Packet_Size: {
        const value = readUint32Bounded(reader, propsEnd);
        if (value === 0) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "Maximum Packet Size must not be 0",
          );
        }
        ret.maximum_packet_size = value;
        break;
      }
      case Property.Wildcard_Subscription_Available:
        ret.wildcard_subscription_available = readBooleanProperty(
          reader,
          propsEnd,
          "Wildcard Subscription Available",
        );
        break;
      case Property.Subscription_Identifier_Available:
        ret.subscription_identifiers_available = readBooleanProperty(
          reader,
          propsEnd,
          "Subscription Identifier Available",
        );
        break;
      case Property.Shared_Subscription_Available:
        ret.shared_subscription_available = readBooleanProperty(
          reader,
          propsEnd,
          "Shared Subscription Available",
        );
        break;
      default: {
        const unhandled: never = id;
        throw new Error(
          `Unknown property identifier: 0x${Number(unhandled).toString(16)}`,
        );
      }
    }
  }
  return ret;
}

/**
 * 3.1 Deserializes a CONNECT packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901033}
 */
function deserializeConnectPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
  options?: PublishDeserializeOptions,
): ConnectPacket {
  assertFlags(fixedHeader, 0, "Connect");
  const ret: ConnectPacket = {
    type: ControlPacketType.Connect,
  };

  // 3.1.2.1 Protocol Name
  const protocol_name = readUTF8String(r, end);
  if (protocol_name !== "MQTT") {
    throw new Error(`received the invalid protocol_name '${protocol_name}'`);
  }

  const protocol_version = readUint8Bounded(r, end);
  if (protocol_version !== 5) {
    throw new Error(
      `received the invalid protocol_version '${protocol_version}'`,
    );
  }

  ret.protocol_name = "MQTT";
  ret.protocol_version = 5;

  const connectFlags = readUint8Bounded(r, end);

  // 3.1.2.3 The reserved flag bit 0 MUST be set to 0.
  if ((connectFlags & 0b0000_0001) !== 0) {
    throw new Error("Invalid Connect flags: reserved bit 0 must be 0");
  }

  const usernameFlag = (connectFlags & 0b1000_0000) !== 0;
  const passwordFlag = (connectFlags & 0b0100_0000) !== 0;
  const willRetainFlag = (connectFlags & 0b0010_0000) !== 0;
  const willQoS = decodeQoS(connectFlags >> 3);
  const willFlag = (connectFlags & 0b0000_0100) !== 0;
  ret.clean_start = (connectFlags & 0b0000_0010) !== 0;

  // 3.1.2.6/3.1.2.7 If the Will Flag is 0 the Will QoS and Will Retain bits
  // MUST be 0. If the Will Flag is 1 the Will QoS MUST NOT be 3.
  if (!willFlag && (willQoS !== QoS.At_most_once_delivery || willRetainFlag)) {
    throw new Error(
      "Invalid Connect flags: Will QoS/Retain set without a Will Flag",
    );
  }
  if (willFlag && willQoS === QoS.Reserved) {
    throw new Error("Invalid Connect flags: Will QoS must not be 3");
  }

  ret.keepalive = readUint16Bounded(r, end) as Seconds;

  const props = readProperties(r, end, undefined, ConnectProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }
  assertAuthProperties(props, "CONNECT");

  // 3.1.3 Payload https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901058
  ret.client_id = readUTF8String(r, end) as ClientID;

  if (willFlag) {
    const willProps = readProperties(r, end, undefined, WillProperties, true);

    const topic = readUTF8String(r, end);

    // 3.1.3.4 The Will Payload is Binary Data; when Payload Format Indicator is
    // UTF-8, decode as strict RFC 3629 UTF-8 (which permits U+0000).
    let payload: string | Uint8Array | DataReader;
    if (willProps?.payload_format_indicator === PayloadFormatIndicator.UTF8) {
      const len = readUint16Bounded(r, end);
      ensureRemaining(r, len, end);
      payload = r.getUTF8String(len);
    } else {
      payload = readBinaryData(r, end);
    }

    ret.will = {
      qos: willQoS,
      retain: willRetainFlag,
      topic: asTopic(topic),
      payload,
    };

    if (willProps !== undefined) {
      ret.will.properties = willProps;
    }
  }

  if (usernameFlag) {
    ret.username = readUTF8String(r, end);
  }

  if (passwordFlag) {
    ret.password = readPassword(r, end, options);
  }

  return ret;
}

/**
 * 3.2 Deserializes a CONNACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901074}
 */
function deserializeConnAckPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
): ConnAckPacket {
  assertFlags(fixedHeader, 0, "ConnAck");
  const ret: ConnAckPacket = {
    type: ControlPacketType.ConnAck,
  };

  // 3.2.2.1 Connect Acknowledge Flags https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901077
  const acknowledgeFlags = readUint8Bounded(r, end);
  // [MQTT-3.2.2-1] Bits 7-1 are reserved and must be 0.
  if (acknowledgeFlags > 1) {
    throw new Error(`Invalid Connect Acknowledge Flags: ${acknowledgeFlags}`);
  }
  const connectReason = readReasonCode<ConnectReasonCode>(
    r,
    end,
    CONNECT_REASON_CODES,
    "CONNACK",
  );
  // [MQTT-3.2.2-4] Session Present must be 0 for a non-success reason code.
  if (acknowledgeFlags === 1 && connectReason !== ConnectReasonCode.Success) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "CONNACK Session Present requires a successful reason code",
    );
  }
  ret.session_present = acknowledgeFlags === 1;
  ret.connect_reason_code = connectReason;

  const props = readProperties(r, end, undefined, ConnAckProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }
  assertAuthProperties(props, "CONNACK");

  return ret;
}

/**
 * 3.3 Deserializes a PUBLISH packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901100}
 */
function deserializePublishPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
  options?: PublishDeserializeOptions,
): PublishPacket {
  const topicRaw = readUTF8String(r, end);
  const qos = decodeQoS(fixedHeader.flags >> 1);

  if (qos === QoS.Reserved) {
    throw new Error("Invalid QoS (3) in PUBLISH packet");
  }

  let packet_identifier: PacketIdentifier | undefined;
  if (qos !== QoS.At_most_once_delivery) {
    packet_identifier = readPacketIdentifier(r, end);
  }

  const props = readProperties(r, end, options, PublishProperties, true);
  const dup = (fixedHeader.flags & 0b1000) !== 0;
  // [MQTT-3.3.1-2] The DUP flag must be 0 for all QoS 0 messages.
  if (qos === QoS.At_most_once_delivery && dup) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "Invalid PUBLISH: DUP must be 0 when QoS is 0",
    );
  }

  // [MQTT-3.3.2-2] Topic Name must be non-empty unless a Topic Alias is set.
  let topic: Topic;
  if (topicRaw !== "") {
    topic = asTopic(topicRaw);
  } else if (props?.topic_alias !== undefined) {
    topic = "" as Topic;
  } else {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "Invalid PUBLISH: topic cannot be empty unless topic_alias is set",
    );
  }

  const ret: PublishPacket = {
    type: ControlPacketType.Publish,
    topic,
  };

  if (dup) {
    ret.dup = true;
  }

  if (fixedHeader.flags & 0b0001) {
    ret.retain = true;
  }

  if (qos !== QoS.At_most_once_delivery) {
    ret.qos = qos;
    ret.packet_identifier = packet_identifier;
  }

  if (props !== undefined) {
    ret.properties = props;
  }

  const remainingSize = end - r.pos;
  if (remainingSize > 0) {
    const mode = options ?? PublishDeserializeOptions.PayloadFormatIndicator;
    if (
      mode === PublishDeserializeOptions.UTF8String ||
      (mode === PublishDeserializeOptions.PayloadFormatIndicator &&
        props?.payload_format_indicator === PayloadFormatIndicator.UTF8)
    ) {
      try {
        ret.payload = r.getUTF8String(remainingSize);
      } catch {
        ret.payload = r.getDataReader(remainingSize);
      }
    } else if (mode === PublishDeserializeOptions.Uint8Array) {
      ret.payload = r.getUint8Array(remainingSize);
    } else {
      ret.payload = r.getDataReader(remainingSize);
    }
  }
  return ret;
}

function deserializePubResponsePacket<
  TType extends
    | ControlPacketType.PubAck
    | ControlPacketType.PubRec
    | ControlPacketType.PubRel
    | ControlPacketType.PubComp,
  TReason extends number,
>(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
  type: TType,
  expectedFlags: number,
  name: string,
  reasonCodes: ByteLookup<TReason>,
): {
  type: TType;
  packet_identifier: PacketIdentifier;
  reason_code?: TReason;
  properties?: {
    reason_string?: string;
    user_properties?: UserProperty[];
  };
} {
  assertFlags(fixedHeader, expectedFlags, name);
  const ret: {
    type: TType;
    packet_identifier: PacketIdentifier;
    reason_code?: TReason;
    properties?: {
      reason_string?: string;
      user_properties?: UserProperty[];
    };
  } = {
    type,
    packet_identifier: readPacketIdentifier(r, end),
  };
  if (r.pos < end) {
    ret.reason_code = readReasonCode<TReason>(
      r,
      end,
      reasonCodes,
      name.toUpperCase(),
    );
    const props = readProperties(r, end, undefined, AckProperties);
    if (props !== undefined) {
      ret.properties = props;
    }
  }
  return ret;
}

function deserializeAckListPacket<
  TType extends ControlPacketType.SubAck | ControlPacketType.UnsubAck,
  TReason extends number,
>(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
  type: TType,
  name: string,
  reasonCodes: ByteLookup<TReason>,
): {
  type: TType;
  packet_identifier: PacketIdentifier;
  reason_codes: TReason[];
  properties?: {
    reason_string?: string;
    user_properties?: UserProperty[];
  };
} {
  assertFlags(fixedHeader, 0, name);
  const ret: {
    type: TType;
    packet_identifier: PacketIdentifier;
    reason_codes: TReason[];
    properties?: {
      reason_string?: string;
      user_properties?: UserProperty[];
    };
  } = {
    type,
    packet_identifier: readPacketIdentifier(r, end),
    reason_codes: [],
  };

  const props = readProperties(r, end, undefined, AckProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }

  const upperName = name.toUpperCase();
  while (r.pos < end) {
    ret.reason_codes.push(
      readReasonCode<TReason>(r, end, reasonCodes, upperName),
    );
  }

  if (ret.reason_codes.length === 0) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      `${name} must contain at least one reason code`,
    );
  }

  return ret;
}

/**
 * 3.8 Deserializes a SUBSCRIBE packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901161}
 */
function deserializeSubscribePacket(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
): SubscribePacket {
  assertFlags(fixedHeader, 0b0010, "Subscribe");

  const ret: SubscribePacket = {
    type: ControlPacketType.Subscribe,
    packet_identifier: readPacketIdentifier(r, end),
    subscriptions: [],
  };

  const props = readProperties(r, end, undefined, SubscribeProperties, true);
  if (props?.subscription_identifier !== undefined) {
    // [MQTT-3.8.2-1] SUBSCRIBE may contain at most one Subscription Identifier.
    if (props.subscription_identifier.length > 1) {
      throw new MqttProtocolError(
        DisconnectReasonCode.Protocol_Error,
        "SUBSCRIBE must not contain multiple Subscription Identifiers",
      );
    }
    ret.properties ??= {};
    ret.properties.subscription_identifier = props.subscription_identifier[0];
  }

  if (props?.user_properties !== undefined) {
    ret.properties ??= {};
    ret.properties.user_properties = props.user_properties;
  }

  while (r.pos < end) {
    // Per MQTT 5.0 §3.8.3, an invalid topic filter is reported via a SUBACK
    // reason code (0x8F Topic Filter invalid), not a wire parse error.
    const topicFilter = readUTF8String(r, end) as TopicFilter;
    const flags = readUint8Bounded(r, end);
    const subscription: {
      // 3.8.3.1
      topic: TopicFilter;
      qos?: QoS; // defaults to QoS.At_most_once_delivery
      no_local?: boolean;
      retain_handling?: RetainHandling; // defaults to Send_retained_messages_at_the_time_of_the_subscribe
      retain_as_published?: boolean;
    } = { topic: topicFilter };
    const qos = decodeQoS(flags);
    // 3.8.3.1 Reserved bits 6-7 MUST be 0, QoS MUST NOT be 3 and Retain
    // Handling MUST NOT be 3.
    if ((flags & 0b1100_0000) !== 0) {
      throw new MqttProtocolError(
        DisconnectReasonCode.Protocol_Error,
        "Invalid Subscribe options: reserved bits must be 0",
      );
    }
    if (qos === QoS.Reserved) {
      throw new MqttProtocolError(
        DisconnectReasonCode.Protocol_Error,
        "Invalid Subscribe options: QoS must not be 3",
      );
    }
    const retainHandlingValue = (flags >> 4) & 0b11;
    const retain_handling = lookupByteEnum(
      RETAIN_HANDLING_VALUES,
      retainHandlingValue,
    );
    if (retain_handling === undefined) {
      throw new MqttProtocolError(
        DisconnectReasonCode.Protocol_Error,
        "Invalid Subscribe options: Retain Handling must not be 3",
      );
    }
    if (qos !== QoS.At_most_once_delivery) {
      subscription.qos = qos;
    }
    if (flags & 0b100) {
      // [MQTT-3.8.3-4] No Local must be 0 for shared subscriptions.
      if (topicFilter.startsWith("$share/")) {
        throw new MqttProtocolError(
          DisconnectReasonCode.Protocol_Error,
          "Invalid Subscribe options: No Local is not allowed for shared subscriptions",
        );
      }
      subscription.no_local = true;
    }

    if (flags & 0b1000) {
      subscription.retain_as_published = true;
    }

    if (
      retain_handling !==
      RetainHandling.Send_retained_messages_at_the_time_of_the_subscribe
    ) {
      subscription.retain_handling = retain_handling;
    }

    ret.subscriptions.push(subscription);
  }

  // [MQTT-3.8.3-2] The payload of a SUBSCRIBE packet must contain at least one
  // topic filter.
  if (ret.subscriptions.length === 0) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "SUBSCRIBE must contain at least one topic filter",
    );
  }

  return ret;
}

/**
 * 3.10 Deserializes an UNSUBSCRIBE packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901179}
 */
function deserializeUnsubscribePacket(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
): UnsubscribePacket {
  assertFlags(fixedHeader, 0b0010, "Unsubscribe");
  const ret: UnsubscribePacket = {
    type: ControlPacketType.Unsubscribe,
    packet_identifier: readPacketIdentifier(r, end),
    topic_filters: [],
  };

  const props = readProperties(r, end, undefined, UnsubscribeProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }

  while (r.pos < end) {
    ret.topic_filters.push(asTopicFilter(readUTF8String(r, end)));
  }

  // [MQTT-3.10.3-2] The payload of an UNSUBSCRIBE packet must contain at least
  // one topic filter.
  if (ret.topic_filters.length === 0) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "UNSUBSCRIBE must contain at least one topic filter",
    );
  }

  return ret;
}

function deserializeDisconnectPayload(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
): DisconnectPacket {
  assertFlags(fixedHeader, 0, "Disconnect");
  const ret: DisconnectPacket = {
    type: ControlPacketType.Disconnect,
  };

  if (r.pos >= end) {
    return ret;
  }

  ret.reason_code = readReasonCode<DisconnectReasonCode>(
    r,
    end,
    DISCONNECT_REASON_CODES,
    "DISCONNECT",
  );

  const props = readProperties(r, end, undefined, DisconnectProperties);
  if (props !== undefined) {
    ret.properties = props;
  }

  return ret;
}

function validateFrameEnd(
  fixedHeader: FixedHeader,
  reader: DataReader,
): number {
  const length = fixedHeader.length;
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError("Read length must be a non-negative integer");
  }
  const remaining = reader.remainingSize;
  if (length > remaining) {
    throw new IncompleteDataError(
      `length (${length}) exceeds the remaining size of the buffer (${remaining})`,
    );
  }
  return reader.pos + length;
}

function assertFrameConsumed(
  fixedHeader: FixedHeader,
  reader: DataReader,
  end: number,
): void {
  if (reader.pos < end) {
    throw new Error(
      `Malformed ${fixedHeader.type} packet: ${end - reader.pos} unexpected trailing byte(s)`,
    );
  }
}

/**
 * 3.14 Deserializes a DISCONNECT packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901205}
 */
export function deserializeDisconnectPacket(
  fixedHeader: FixedHeader,
  reader: DataReader,
): DisconnectPacket {
  const end = validateFrameEnd(fixedHeader, reader);
  const packet = deserializeDisconnectPayload(fixedHeader, reader, end);
  assertFrameConsumed(fixedHeader, reader, end);
  return packet;
}

function deserializeAuthPayload(
  fixedHeader: FixedHeader,
  r: DataReader,
  end: number,
): AuthPacket {
  assertFlags(fixedHeader, 0, "Auth");
  const ret: AuthPacket = {
    type: ControlPacketType.Auth,
  };

  if (r.pos >= end) {
    return ret;
  }

  ret.reason_code = readReasonCode<AuthReasonCode>(
    r,
    end,
    AUTH_REASON_CODES,
    "AUTH",
  );

  // 3.15.2.2.1 Property Length is mandatory whenever Remaining Length > 0.
  const props = readProperties(r, end, undefined, AuthProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }
  assertAuthProperties(props, "AUTH");

  return ret;
}

/**
 * 3.15 Deserializes an AUTH packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901217}
 */
export function deserializeAuthPacket(
  fixedHeader: FixedHeader,
  reader: DataReader,
): AuthPacket {
  const end = validateFrameEnd(fixedHeader, reader);
  const packet = deserializeAuthPayload(fixedHeader, reader, end);
  assertFrameConsumed(fixedHeader, reader, end);
  return packet;
}

/**
 * Deserializes any MQTT packet from binary data.
 * @param fixedHeader - The packet's fixed header
 * @param reader - The data reader positioned after the fixed header
 * @param options - Optional payload deserialization options for PUBLISH packets
 * @returns The deserialized packet
 * @throws If the packet type is not implemented or invalid
 */
export function deserializePacket(
  fixedHeader: FixedHeader,
  reader: DataReader,
  options?: PublishDeserializeOptions,
): AllPacket {
  const end = validateFrameEnd(fixedHeader, reader);
  let packet: AllPacket;
  switch (fixedHeader.type) {
    case ControlPacketType.Connect:
      packet = deserializeConnectPacket(fixedHeader, reader, end, options);
      break;
    case ControlPacketType.ConnAck:
      packet = deserializeConnAckPacket(fixedHeader, reader, end);
      break;
    case ControlPacketType.Publish:
      packet = deserializePublishPacket(fixedHeader, reader, end, options);
      break;
    case ControlPacketType.PubAck:
      packet = deserializePubResponsePacket(
        fixedHeader,
        reader,
        end,
        ControlPacketType.PubAck,
        0,
        "PubAck",
        PUBACK_REASON_CODES,
      );
      break;
    case ControlPacketType.PubRec:
      packet = deserializePubResponsePacket(
        fixedHeader,
        reader,
        end,
        ControlPacketType.PubRec,
        0,
        "PubRec",
        PUBREC_REASON_CODES,
      );
      break;
    case ControlPacketType.PubRel:
      packet = deserializePubResponsePacket(
        fixedHeader,
        reader,
        end,
        ControlPacketType.PubRel,
        0b0010,
        "PubRel",
        PUBREL_REASON_CODES,
      );
      break;
    case ControlPacketType.PubComp:
      packet = deserializePubResponsePacket(
        fixedHeader,
        reader,
        end,
        ControlPacketType.PubComp,
        0,
        "PubComp",
        PUBCOMP_REASON_CODES,
      );
      break;
    case ControlPacketType.Subscribe:
      packet = deserializeSubscribePacket(fixedHeader, reader, end);
      break;
    case ControlPacketType.SubAck:
      packet = deserializeAckListPacket(
        fixedHeader,
        reader,
        end,
        ControlPacketType.SubAck,
        "SubAck",
        SUBACK_REASON_CODES,
      );
      break;
    case ControlPacketType.Unsubscribe:
      packet = deserializeUnsubscribePacket(fixedHeader, reader, end);
      break;
    case ControlPacketType.UnsubAck:
      packet = deserializeAckListPacket(
        fixedHeader,
        reader,
        end,
        ControlPacketType.UnsubAck,
        "UnsubAck",
        UNSUBACK_REASON_CODES,
      );
      break;
    case ControlPacketType.PingResp:
    case ControlPacketType.PingReq:
      assertFlags(fixedHeader, 0, String(fixedHeader.type));
      packet = { type: fixedHeader.type };
      break;
    case ControlPacketType.Disconnect:
      packet = deserializeDisconnectPayload(fixedHeader, reader, end);
      break;
    case ControlPacketType.Auth:
      packet = deserializeAuthPayload(fixedHeader, reader, end);
      break;
    case ControlPacketType.Reserved:
    default:
      throw new Error(`not implemented yet ${fixedHeader.type}`);
  }
  assertFrameConsumed(fixedHeader, reader, end);
  return packet;
}
