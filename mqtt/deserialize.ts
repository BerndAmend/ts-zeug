/**
 * MQTT 5.0 packet deserialization utilities.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import type { DataReader } from "../helper/mod.ts";
import {
  type AllPacket,
  ConnectReasonCode,
  type AllProperties,
  asTopic,
  asTopicFilter,
  type AuthPacket,
  ControlPacketType,
  PayloadFormatIndicator,
  AuthReasonCode,
  type ClientID,
  type ConnAckPacket,
  type ConnectPacket,
  type DisconnectPacket,
  DisconnectReasonCode,
  type FixedHeader,
  MqttProtocolError,
  type PacketIdentifier,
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
  type Seconds,
  type SubAckPacket,
  SubAckReasonCode,
  type SubscribePacket,
  type Topic,
  type TopicFilter,
  type UnsubAckPacket,
  UnsubAckReasonCode,
  type UnsubscribePacket,
} from "./packets.ts";

function readVariableByteInteger(reader: DataReader): number;
function readVariableByteInteger(
  reader: DataReader,
  gracefullyHandleIncompleteNumbers?: boolean,
): number | undefined;

function readVariableByteInteger(
  reader: DataReader,
  gracefullyHandleIncompleteNumbers?: boolean,
): number | undefined {
  let multiplier = 1;
  let value = 0;

  // A Variable Byte Integer has at most four bytes. Checking the
  // continuation bit of the fourth byte is essential: waiting for a fifth
  // byte would make a malformed header indistinguishable from an incomplete
  // one, and streaming consumers could then wait forever.
  for (let byteIndex = 0; byteIndex < 4; byteIndex++) {
    let encodedByte: number;
    try {
      encodedByte = reader.getUint8();
    } catch (e) {
      if (gracefullyHandleIncompleteNumbers) {
        return undefined;
      }
      throw e;
    }

    value += (encodedByte & 127) * multiplier;

    if ((encodedByte & 128) === 0) {
      // [MQTT-1.5.5-1] The encoding must use the minimum number of bytes.
      if (byteIndex > 0 && (encodedByte & 127) === 0) {
        throw new Error("Malformed Variable Byte Integer");
      }
      return value;
    }

    if (byteIndex === 3) {
      throw new Error("Malformed Variable Byte Integer");
    }
    multiplier *= 128;
  }

  throw new Error("Malformed Variable Byte Integer");
}

function enumValue<T extends number>(
  values: Record<string, T | string>,
  value: number,
): T | undefined {
  const member = value as T;
  return Object.hasOwn(values, member) ? member : undefined;
}

function readReasonCode<T extends number>(
  reader: DataReader,
  values: Record<string, T | string>,
  packet: string,
): T {
  const value = reader.getUint8();
  const reason = enumValue(values, value);
  if (reason === undefined) {
    throw new Error(`Invalid ${packet} reason code: 0x${value.toString(16)}`);
  }
  return reason;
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

/**
 * Called during deserialization to resolve a topic alias to the actual topic
 * string. Returns undefined if the alias is unknown, in which case the topic
 * remains empty.
 */
export type TopicAliasResolver = (topicAlias: number) => Topic | undefined;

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
  const type = enumValue(ControlPacketType, d >> 4);
  if (type === undefined || type === ControlPacketType.Reserved) {
    reader.pos = start;
    throw new Error(`Unknown control packet type: ${d >> 4}`);
  }
  const len = readVariableByteInteger(reader, true);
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

function readUTF8String(reader: DataReader): string {
  const len = reader.getUint16();
  const pos = reader.pos;
  const str = reader.getUTF8String(len);
  // [MQTT-1.5.4-2] A UTF-8 Encoded String MUST NOT include an encoding of the
  // null character U+0000.
  if (str.includes("\u0000")) {
    reader.pos = pos - 2;
    throw new Error("Invalid MQTT UTF-8 string: cannot contain U+0000");
  }
  return str;
}

/** Strict UTF-8 decoder used to validate PUBLISH payloads and passwords. */
const strictUTF8Decoder = /* @__PURE__ */ new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * Reads the CONNECT password field. MQTT defines it as Binary Data; valid
 * UTF-8 without NUL bytes is returned as a string (unless `options` requests
 * `PublishDeserializeOptions.Uint8Array`), and arbitrary binary data is returned as a `Uint8Array`.
 */
function readPassword(
  reader: DataReader,
  options?: PublishDeserializeOptions,
): string | Uint8Array {
  const len = reader.getUint16();
  const data = reader.getUint8Array(len);
  if (options === PublishDeserializeOptions.Uint8Array || data.includes(0)) {
    return data.slice();
  }
  try {
    return strictUTF8Decoder.decode(data);
  } catch {
    return data.slice();
  }
}

/**
 * Decodes a UTF-8 string and throws when the bytes are not valid UTF-8. On
 * failure the reader position is restored so the caller can fall back.
 */
function readStrictUTF8String(reader: DataReader, byteLength: number): string {
  const pos = reader.pos;
  try {
    return strictUTF8Decoder.decode(reader.getUint8Array(byteLength));
  } catch (e) {
    reader.pos = pos;
    throw e;
  }
}

/**
 * Reads a Packet Identifier (2 byte integer). Per MQTT 5.0 [MQTT-2.2.1-2] a
 * Packet Identifier of 0 is a Protocol Error.
 */
function readPacketIdentifier(reader: DataReader): PacketIdentifier {
  const identifier = reader.getUint16();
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
  options?: PublishDeserializeOptions,
): Uint8Array | DataReader {
  const len = reader.getUint16();
  if (options === PublishDeserializeOptions.Uint8Array) {
    return reader.getUint8Array(len);
  }
  return reader.getDataReader(len);
}

type PropertySet = ReadonlySet<Property>;

function propertySet(...properties: Property[]): PropertySet {
  return new Set(properties);
}

const ConnectProperties = /* @__PURE__ */ propertySet(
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

const WillProperties = /* @__PURE__ */ propertySet(
  Property.Will_Delay_Interval,
  Property.Payload_Format_Indicator,
  Property.Message_Expiry_Interval,
  Property.Content_Type,
  Property.Response_Topic,
  Property.Correlation_Data,
  Property.User_Property,
);

const ConnAckProperties = /* @__PURE__ */ propertySet(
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

const PublishProperties = /* @__PURE__ */ propertySet(
  Property.Payload_Format_Indicator,
  Property.Message_Expiry_Interval,
  Property.Topic_Alias,
  Property.Response_Topic,
  Property.Correlation_Data,
  Property.User_Property,
  Property.Subscription_Identifier,
  Property.Content_Type,
);

const AckProperties = /* @__PURE__ */ propertySet(
  Property.Reason_String,
  Property.User_Property,
);

const SubscribeProperties = /* @__PURE__ */ propertySet(
  Property.Subscription_Identifier,
  Property.User_Property,
);

const UnsubscribeProperties = /* @__PURE__ */ propertySet(
  Property.User_Property,
);

const DisconnectProperties = /* @__PURE__ */ propertySet(
  Property.Session_Expiry_Interval,
  Property.Reason_String,
  Property.User_Property,
  Property.Server_Reference,
);

const AuthProperties = /* @__PURE__ */ propertySet(
  Property.Authentication_Method,
  Property.Authentication_Data,
  Property.Reason_String,
  Property.User_Property,
);

/**
 * Reads the properties from a reader.
 * https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc464547805
 * @param reader - The data reader
 * @param options - How to decode binary property values
 * @param allowed - Property identifiers allowed in this packet context
 * @param required - Whether the Property Length field must be present
 * @returns The parsed properties, or undefined if no properties are present
 */
function readProperties(
  reader: DataReader,
  options?: PublishDeserializeOptions,
  allowed?: PropertySet,
  required = false,
): AllProperties | undefined {
  if (!reader.hasMoreData) {
    if (required) {
      throw new Error("Missing Property Length");
    }
    return undefined;
  }

  const length = readVariableByteInteger(reader);

  if (length === 0) {
    return undefined;
  }

  const r = reader.getDataReader(length);
  const ret: AllProperties = {};
  // All MQTT 5.0 property identifiers are below 0x2b, so a pair of 32-bit
  // masks is enough for duplicate detection and avoids a Set allocation.
  let seenLow = 0;
  let seenHigh = 0;

  while (r.pos < length) {
    const idValue = r.getUint8();
    const id = enumValue(Property, idValue);
    if (id === undefined) {
      throw new Error(`Unknown property identifier: 0x${idValue.toString(16)}`);
    }
    if (allowed !== undefined && !allowed.has(id)) {
      throw new Error(
        `Property 0x${idValue.toString(16)} is not allowed in this packet`,
      );
    }
    // [MQTT-2.2.2-1] A property MUST NOT appear more than once, except for
    // the User Property and (in PUBLISH) the Subscription Identifier.
    if (
      id !== Property.User_Property &&
      id !== Property.Subscription_Identifier
    ) {
      const bit = 1 << (idValue & 0x1f);
      if (idValue < 0x20) {
        if (seenLow & bit) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Duplicate property identifier: 0x${idValue.toString(16)}`,
          );
        }
        seenLow |= bit;
      } else {
        if (seenHigh & bit) {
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
        const value = r.getUint8();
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
        ret.message_expiry_interval = r.getUint32() as Seconds;
        break;
      case Property.Content_Type:
        ret.content_type = readUTF8String(r);
        break;
      case Property.Response_Topic:
        ret.response_topic = asTopic(readUTF8String(r));
        break;
      case Property.Correlation_Data:
        ret.correlation_data = readBinaryData(r, options);
        break;
      case Property.Subscription_Identifier: {
        const subscriptionIdentifier = readVariableByteInteger(r);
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
        ret.session_expiry_interval = r.getUint32() as Seconds;
        break;
      case Property.Assigned_Client_Identifier:
        ret.assigned_client_id = readUTF8String(r) as ClientID; // mosquitto sends as client ids that contain more characters than required by the mqtt spec
        break;
      case Property.Server_Keep_Alive:
        ret.server_keep_alive = r.getUint16() as Seconds;
        break;
      case Property.Authentication_Method:
        ret.authentication_method = readUTF8String(r);
        break;
      case Property.Authentication_Data:
        ret.authentication_data = readBinaryData(r);
        break;
      case Property.Request_Problem_Information: {
        const value = r.getUint8();
        if (value > 1) {
          throw new Error(`Invalid Request Problem Information: ${value}`);
        }
        ret.request_problem_information = value !== 0;
        break;
      }
      case Property.Will_Delay_Interval:
        ret.will_delay_interval = r.getUint32() as Seconds;
        break;
      case Property.Request_Response_Information: {
        const value = r.getUint8();
        if (value > 1) {
          throw new Error(`Invalid Request Response Information: ${value}`);
        }
        ret.request_response_information = value !== 0;
        break;
      }
      case Property.Response_Information:
        ret.response_information = readUTF8String(r);
        break;
      case Property.Server_Reference:
        ret.server_reference = readUTF8String(r);
        break;
      case Property.Reason_String:
        ret.reason_string = readUTF8String(r);
        break;
      case Property.Receive_Maximum: {
        const value = r.getUint16();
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
        ret.topic_alias_maximum = r.getUint16();
        break;
      case Property.Topic_Alias: {
        const value = r.getUint16();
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
        const value = r.getUint8();
        if (value === 2) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            `Invalid Maximum QoS: ${value}`,
          );
        }
        const maximumQos = enumValue(QoS, value);
        if (value > 1 || maximumQos === undefined) {
          throw new Error(`Invalid Maximum QoS: ${value}`);
        }
        ret.maximum_QoS = maximumQos;
        break;
      }
      case Property.Retain_Available: {
        const value = r.getUint8();
        if (value > 1) {
          throw new Error(`Invalid Retain Available: ${value}`);
        }
        ret.retain_available = value === 1;
        break;
      }
      case Property.User_Property:
        ret.user_properties ??= [];
        ret.user_properties.push({
          key: readUTF8String(r),
          value: readUTF8String(r),
        });
        break;
      case Property.Maximum_Packet_Size: {
        const value = r.getUint32();
        if (value === 0) {
          throw new MqttProtocolError(
            DisconnectReasonCode.Protocol_Error,
            "Maximum Packet Size must not be 0",
          );
        }
        ret.maximum_packet_size = value;
        break;
      }
      case Property.Wildcard_Subscription_Available: {
        const value = r.getUint8();
        if (value > 1) {
          throw new Error(`Invalid Wildcard Subscription Available: ${value}`);
        }
        ret.wildcard_subscription_available = value !== 0;
        break;
      }
      case Property.Subscription_Identifier_Available: {
        const value = r.getUint8();
        if (value > 1) {
          throw new Error(
            `Invalid Subscription Identifier Available: ${value}`,
          );
        }
        ret.subscription_identifiers_available = value !== 0;
        break;
      }
      case Property.Shared_Subscription_Available: {
        const value = r.getUint8();
        if (value > 1) {
          throw new Error(`Invalid Shared Subscription Available: ${value}`);
        }
        ret.shared_subscription_available = value !== 0;
        break;
      }
      default:
        // MQTT 5.0 properties carry no encoding discriminator: the value format
        // is implicit in the identifier, so an unknown identifier cannot be safely
        // skipped (its value length is unknown). Reject it as a protocol error.
        throw new Error(
          `Unknown property identifier: 0x${idValue.toString(16)}`,
        );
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
  options?: PublishDeserializeOptions,
): ConnectPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for Connect packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: ConnectPacket = {
    type: ControlPacketType.Connect,
  };

  // 3.1.2.1 Protocol Name
  const protocol_name = readUTF8String(r);
  if (protocol_name !== "MQTT") {
    throw new Error(`received the invalid protocol_name '${protocol_name}'`);
  }

  const protocol_version = r.getUint8();
  if (protocol_version !== 5) {
    throw new Error(
      `received the invalid protocol_version '${protocol_version}'`,
    );
  }

  ret.protocol_name = "MQTT";
  ret.protocol_version = 5;

  const connectFlags = r.getUint8();

  // 3.1.2.3 The reserved flag bit 0 MUST be set to 0.
  if ((connectFlags & 0b0000_0001) !== 0) {
    throw new Error("Invalid Connect flags: reserved bit 0 must be 0");
  }

  const usernameFlag = (connectFlags & 0b1000_0000) !== 0;
  const passwordFlag = (connectFlags & 0b0100_0000) !== 0;
  const willRetainFlag = (connectFlags & 0b0010_0000) !== 0;
  const willQoSValue = (connectFlags & 0b0001_1000) >> 3;
  const willQoS = enumValue(QoS, willQoSValue);
  if (willQoS === undefined) {
    throw new Error(`Invalid Will QoS: ${willQoSValue}`);
  }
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

  ret.keepalive = r.getUint16() as Seconds;

  const props = readProperties(r, undefined, ConnectProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }
  if (
    props?.authentication_data !== undefined &&
    props.authentication_method === undefined
  ) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "CONNECT Authentication Data requires an Authentication Method",
    );
  }

  // 3.1.3 Payload https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901058
  ret.client_id = readUTF8String(r) as ClientID;

  if (willFlag) {
    const willProps = readProperties(r, undefined, WillProperties, true);

    const topic = readUTF8String(r);

    // 3.1.3.4 The Will Payload is Binary Data; when Payload Format Indicator is
    // UTF-8, decode as strict RFC 3629 UTF-8 (which permits U+0000).
    let payload: string | Uint8Array | DataReader;
    if (willProps?.payload_format_indicator === PayloadFormatIndicator.UTF8) {
      const len = r.getUint16();
      payload = readStrictUTF8String(r, len);
    } else {
      payload = readBinaryData(r);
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
    ret.username = readUTF8String(r);
  }

  if (passwordFlag) {
    ret.password = readPassword(r, options);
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
): ConnAckPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for ConnAck packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: ConnAckPacket = {
    type: ControlPacketType.ConnAck,
  };

  // 3.2.2.1 Connect Acknowledge Flags https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901077
  const acknowledgeFlags = r.getUint8();
  // [MQTT-3.2.2-1] Bits 7-1 are reserved and must be 0.
  if (acknowledgeFlags > 1) {
    throw new Error(`Invalid Connect Acknowledge Flags: ${acknowledgeFlags}`);
  }
  const connectReasonValue = r.getUint8();
  const connectReason = enumValue(ConnectReasonCode, connectReasonValue);
  if (connectReason === undefined) {
    throw new Error(`Invalid Connect Reason Code: ${connectReasonValue}`);
  }
  // [MQTT-3.2.2-4] Session Present must be 0 for a non-success reason code.
  if (acknowledgeFlags === 1 && connectReason !== ConnectReasonCode.Success) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "CONNACK Session Present requires a successful reason code",
    );
  }
  ret.session_present = acknowledgeFlags === 1;
  ret.connect_reason_code = connectReason;

  const props = readProperties(r, undefined, ConnAckProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }
  if (
    props?.authentication_data !== undefined &&
    props.authentication_method === undefined
  ) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "CONNACK Authentication Data requires an Authentication Method",
    );
  }

  return ret;
}

/**
 * 3.3 Deserializes a PUBLISH packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901100}
 */
function deserializePublishPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
  options?: PublishDeserializeOptions,
  resolveTopicAlias?: TopicAliasResolver,
): PublishPacket {
  const topicRaw = readUTF8String(r);
  const qosValue = (fixedHeader.flags >> 1) & 0b11;
  const qos = enumValue(QoS, qosValue);
  if (qos === undefined) {
    throw new Error(`Invalid QoS (${qosValue}) in PUBLISH packet`);
  }

  if (qos === QoS.Reserved) {
    throw new Error("Invalid QoS (3) in PUBLISH packet");
  }

  let packet_identifier: PacketIdentifier | undefined;
  if (qos !== QoS.At_most_once_delivery) {
    packet_identifier = readPacketIdentifier(r);
  }

  const props = readProperties(r, options, PublishProperties, true);
  const dup = (fixedHeader.flags & 0b1000) !== 0;
  // [MQTT-3.3.1-2] The DUP flag must be 0 for all QoS 0 messages.
  if (qos === QoS.At_most_once_delivery && dup) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "Invalid PUBLISH: DUP must be 0 when QoS is 0",
    );
  }

  // [MQTT-3.3.2-8] A Topic Alias of 0 is not permitted.
  if (props?.topic_alias === 0) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Topic_Alias_invalid,
      "Invalid Topic Alias: must not be 0",
    );
  }

  // [MQTT-3.3.2-2] Topic Name must be non-empty unless a Topic Alias is set.
  let topic: Topic;
  if (topicRaw !== "") {
    topic = asTopic(topicRaw);
  } else if (props?.topic_alias !== undefined) {
    topic = resolveTopicAlias?.(props.topic_alias) ?? ("" as Topic);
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

  if (fixedHeader.flags & 0b1000) {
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

  const remainingSize = r.remainingSize;
  if (remainingSize > 0) {
    switch (options ?? PublishDeserializeOptions.PayloadFormatIndicator) {
      case PublishDeserializeOptions.PayloadFormatIndicator:
        if (props?.payload_format_indicator === PayloadFormatIndicator.UTF8) {
          try {
            ret.payload = readStrictUTF8String(r, remainingSize);
          } catch {
            ret.payload = r.getDataReader(remainingSize);
          }
        } else {
          ret.payload = r.getDataReader(remainingSize);
        }
        break;
      case PublishDeserializeOptions.UTF8String:
        try {
          ret.payload = readStrictUTF8String(r, remainingSize);
        } catch {
          ret.payload = r.getDataReader(remainingSize);
        }
        break;
      case PublishDeserializeOptions.DataReader:
        ret.payload = r.getDataReader(remainingSize);
        break;
      case PublishDeserializeOptions.Uint8Array:
        ret.payload = r.getUint8Array(remainingSize);
        break;
    }
  }
  return ret;
}

/**
 * 3.4 Deserializes a PUBACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901121}
 */
function deserializePubAckPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
): PubAckPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for PubAck packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: PubAckPacket = {
    type: ControlPacketType.PubAck,
    packet_identifier: readPacketIdentifier(r),
  };
  if (r.hasMoreData) {
    ret.reason_code = readReasonCode<PubAckReasonCode>(
      r,
      PubAckReasonCode,
      "PUBACK",
    );
    const props = readProperties(r, undefined, AckProperties);
    if (props !== undefined) {
      ret.properties = props;
    }
  }
  return ret;
}

/**
 * 3.5 Deserializes a PUBREC packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800421}
 */
function deserializePubRecPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
): PubRecPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for PubRec packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: PubRecPacket = {
    type: ControlPacketType.PubRec,
    packet_identifier: readPacketIdentifier(r),
  };
  if (r.hasMoreData) {
    ret.reason_code = readReasonCode<PubRecReasonCode>(
      r,
      PubRecReasonCode,
      "PUBREC",
    );
    const props = readProperties(r, undefined, AckProperties);
    if (props !== undefined) {
      ret.properties = props;
    }
  }
  return ret;
}

/**
 * 3.6 Deserializes a PUBREL packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc384800426}
 */
function deserializePubRelPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
): PubRelPacket {
  if (fixedHeader.flags !== 0b0010) {
    throw new Error(
      `Invalid flags for PubRel packet: ${fixedHeader.flags}, expected 0b0010`,
    );
  }
  const ret: PubRelPacket = {
    type: ControlPacketType.PubRel,
    packet_identifier: readPacketIdentifier(r),
  };
  if (r.hasMoreData) {
    ret.reason_code = readReasonCode<PubRelReasonCode>(
      r,
      PubRelReasonCode,
      "PUBREL",
    );
    const props = readProperties(r, undefined, AckProperties);
    if (props !== undefined) {
      ret.properties = props;
    }
  }
  return ret;
}

/**
 * 3.7 Deserializes a PUBCOMP packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc511988628}
 */
function deserializePubCompPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
): PubCompPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for PubComp packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: PubCompPacket = {
    type: ControlPacketType.PubComp,
    packet_identifier: readPacketIdentifier(r),
  };
  if (r.hasMoreData) {
    ret.reason_code = readReasonCode<PubCompReasonCode>(
      r,
      PubCompReasonCode,
      "PUBCOMP",
    );
    const props = readProperties(r, undefined, AckProperties);
    if (props !== undefined) {
      ret.properties = props;
    }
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
): SubscribePacket {
  if (fixedHeader.flags !== 0b0010) {
    throw new Error(
      `Invalid flags for Subscribe packet: ${fixedHeader.flags}, expected 0b0010`,
    );
  }

  const ret: SubscribePacket = {
    type: ControlPacketType.Subscribe,
    packet_identifier: readPacketIdentifier(r),
    subscriptions: [],
  };

  const props = readProperties(r, undefined, SubscribeProperties, true);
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

  while (r.hasMoreData) {
    // Filter validity is a broker decision: an invalid filter must get a
    // SUBACK reason code, not a connection teardown. The server validates it.
    const topicFilter = readUTF8String(r) as TopicFilter;
    const flags = r.getUint8();
    const subscription: {
      // 3.8.3.1
      topic: TopicFilter;
      qos?: QoS; // defaults to QoS.At_most_once_delivery
      no_local?: boolean;
      retain_handling?: RetainHandling; // defaults to Send_retained_messages_at_the_time_of_the_subscribe
      retain_as_published?: boolean;
    } = { topic: topicFilter };
    const qosValue = flags & 0b11;
    const qos = enumValue(QoS, qosValue);
    // 3.8.3.1 Reserved bits 6-7 MUST be 0, QoS MUST NOT be 3 and Retain
    // Handling MUST NOT be 3.
    if ((flags & 0b1100_0000) !== 0) {
      throw new Error("Invalid Subscribe options: reserved bits must be 0");
    }
    if (qos === undefined || qos === QoS.Reserved) {
      throw new Error("Invalid Subscribe options: QoS must not be 3");
    }
    const retainHandlingValue = (flags >> 4) & 0b11;
    const retain_handling = enumValue(RetainHandling, retainHandlingValue);
    if (retain_handling === undefined) {
      throw new Error(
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
 * 3.9 Deserializes a SUBACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901171}
 */
function deserializeSubAckPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
): SubAckPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for SubAck packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: SubAckPacket = {
    type: ControlPacketType.SubAck,
    packet_identifier: readPacketIdentifier(r),
    reason_codes: [],
  };

  const props = readProperties(r, undefined, AckProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }

  while (r.hasMoreData) {
    ret.reason_codes.push(
      readReasonCode<SubAckReasonCode>(r, SubAckReasonCode, "SUBACK"),
    );
  }

  if (ret.reason_codes.length === 0) {
    // [MQTT-3.9.3-2] A SUBACK must contain at least one reason code.
    throw new Error("SubAck must contain at least one reason code");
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
): UnsubscribePacket {
  if (fixedHeader.flags !== 0b0010) {
    throw new Error(
      `Invalid flags for Unsubscribe packet: ${fixedHeader.flags}, expected 0b0010`,
    );
  }
  const ret: UnsubscribePacket = {
    type: ControlPacketType.Unsubscribe,
    packet_identifier: readPacketIdentifier(r),
    topic_filters: [],
  };

  const props = readProperties(r, undefined, UnsubscribeProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }

  while (r.hasMoreData) {
    ret.topic_filters.push(asTopicFilter(readUTF8String(r)));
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

/**
 * 3.11 Deserializes an UNSUBACK packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901187}
 */
function deserializeUnsubAckPacket(
  fixedHeader: FixedHeader,
  r: DataReader,
): UnsubAckPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for UnsubAck packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: UnsubAckPacket = {
    type: ControlPacketType.UnsubAck,
    packet_identifier: readPacketIdentifier(r),
    reason_codes: [],
  };

  const props = readProperties(r, undefined, AckProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }

  while (r.hasMoreData) {
    ret.reason_codes.push(
      readReasonCode<UnsubAckReasonCode>(r, UnsubAckReasonCode, "UNSUBACK"),
    );
  }

  if (ret.reason_codes.length === 0) {
    // [MQTT-3.11.3-2] An UNSUBACK must contain at least one reason code.
    throw new Error("UnsubAck must contain at least one reason code");
  }

  return ret;
}

function deserializeDisconnectPayload(
  fixedHeader: FixedHeader,
  r: DataReader,
): DisconnectPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for Disconnect packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: DisconnectPacket = {
    type: ControlPacketType.Disconnect,
  };

  if (!r.hasMoreData) {
    return ret;
  }

  ret.reason_code = readReasonCode<DisconnectReasonCode>(
    r,
    DisconnectReasonCode,
    "DISCONNECT",
  );

  const props = readProperties(r, undefined, DisconnectProperties);
  if (props !== undefined) {
    ret.properties = props;
  }

  return ret;
}

/**
 * 3.14 Deserializes a DISCONNECT packet.
 * @see {@link https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901205}
 */
export function deserializeDisconnectPacket(
  fixedHeader: FixedHeader,
  reader: DataReader,
): DisconnectPacket {
  const r = reader.getDataReader(fixedHeader.length);
  const packet = deserializeDisconnectPayload(fixedHeader, r);
  if (r.hasMoreData) {
    throw new Error(
      `Malformed ${fixedHeader.type} packet: ${r.remainingSize} unexpected trailing byte(s)`,
    );
  }
  return packet;
}

function deserializeAuthPayload(
  fixedHeader: FixedHeader,
  r: DataReader,
): AuthPacket {
  if (fixedHeader.flags !== 0) {
    throw new Error(
      `Invalid flags for Auth packet: ${fixedHeader.flags}, expected 0`,
    );
  }
  const ret: AuthPacket = {
    type: ControlPacketType.Auth,
  };

  if (!r.hasMoreData) {
    return ret;
  }

  ret.reason_code = readReasonCode<AuthReasonCode>(r, AuthReasonCode, "AUTH");

  // 3.15.2.2.1 Property Length is mandatory whenever Remaining Length > 0.
  const props = readProperties(r, undefined, AuthProperties, true);
  if (props !== undefined) {
    ret.properties = props;
  }
  if (
    props?.authentication_data !== undefined &&
    props.authentication_method === undefined
  ) {
    throw new MqttProtocolError(
      DisconnectReasonCode.Protocol_Error,
      "AUTH Authentication Data requires an Authentication Method",
    );
  }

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
  const r = reader.getDataReader(fixedHeader.length);
  const packet = deserializeAuthPayload(fixedHeader, r);
  if (r.hasMoreData) {
    throw new Error(
      `Malformed ${fixedHeader.type} packet: ${r.remainingSize} unexpected trailing byte(s)`,
    );
  }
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
  resolveTopicAlias?: TopicAliasResolver,
): AllPacket {
  const r = reader.getDataReader(fixedHeader.length);
  let packet: AllPacket | undefined;
  switch (fixedHeader.type) {
    case ControlPacketType.Reserved:
      break;
    case ControlPacketType.Connect:
      packet = deserializeConnectPacket(fixedHeader, r, options);
      break;
    case ControlPacketType.ConnAck:
      packet = deserializeConnAckPacket(fixedHeader, r);
      break;
    case ControlPacketType.Publish:
      packet = deserializePublishPacket(
        fixedHeader,
        r,
        options,
        resolveTopicAlias,
      );
      break;
    case ControlPacketType.PubAck:
      packet = deserializePubAckPacket(fixedHeader, r);
      break;
    case ControlPacketType.PubRec:
      packet = deserializePubRecPacket(fixedHeader, r);
      break;
    case ControlPacketType.PubRel:
      packet = deserializePubRelPacket(fixedHeader, r);
      break;
    case ControlPacketType.PubComp:
      packet = deserializePubCompPacket(fixedHeader, r);
      break;
    case ControlPacketType.Subscribe:
      packet = deserializeSubscribePacket(fixedHeader, r);
      break;
    case ControlPacketType.SubAck:
      packet = deserializeSubAckPacket(fixedHeader, r);
      break;
    case ControlPacketType.Unsubscribe:
      packet = deserializeUnsubscribePacket(fixedHeader, r);
      break;
    case ControlPacketType.UnsubAck:
      packet = deserializeUnsubAckPacket(fixedHeader, r);
      break;
    case ControlPacketType.PingResp:
    case ControlPacketType.PingReq:
      if (fixedHeader.flags !== 0) {
        throw new Error(
          `Invalid flags for ${fixedHeader.type} packet: ${fixedHeader.flags}, expected 0`,
        );
      }
      packet = { type: fixedHeader.type };
      break;
    case ControlPacketType.Disconnect:
      packet = deserializeDisconnectPayload(fixedHeader, r);
      break;
    case ControlPacketType.Auth:
      packet = deserializeAuthPayload(fixedHeader, r);
      break;
  }
  if (packet === undefined) {
    throw new Error(`not implemented yet ${fixedHeader.type}`);
  }
  if (r.hasMoreData) {
    throw new Error(
      `Malformed ${fixedHeader.type} packet: ${r.remainingSize} unexpected trailing byte(s)`,
    );
  }
  return packet;
}
