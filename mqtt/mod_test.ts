/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import { test, vi } from "vitest";
import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "../test_util.ts";
import { DataReader, deadline } from "../helper/mod.ts";
import * as m from "./mod.ts";

function mustReadFixedHeader(r: DataReader): m.FixedHeader {
  const h = m.readFixedHeader(r);
  assert(h !== undefined, "expected fixed header");
  return h;
}

// asTopic
test("asTopic: valid topics", () => {
  m.asTopic("foo");
  m.asTopic("foo/bar");
  m.asTopic("foo/bar/baz");
  m.asTopic("foo-bar_123");
  m.asTopic("ä/ö/ü/&");
  m.asTopic("/foo");
  m.asTopic("/foo/bar");
});

test("asTopic: invalid topics", () => {
  const invalid = [
    "",
    "foo\u0000bar",
    "#",
    "foo/#",
    "foo/bar#",
    "foo/#/bar",
    "foo/+/bar",
    "+/foo/bar",
    "foo/bar+",
    "foo/bar/#",
    "foo/bar/#/baz",
    "foo/bar/+/baz",
    "foo/bar+foo",
    "foo/bar#foo",
  ];
  for (const t of invalid) {
    assertThrows(() => m.asTopic(t));
  }
});

// asTopicFilter
test("asTopicFilter: valid filters", () => {
  m.asTopicFilter("foo");
  m.asTopicFilter("foo/bar");
  m.asTopicFilter("foo/+");
  m.asTopicFilter("+/bar");
  m.asTopicFilter("+/+/baz");
  m.asTopicFilter("foo/+/baz");
  m.asTopicFilter("#");
  m.asTopicFilter("foo/#");
  m.asTopicFilter("foo/bar/#");
  m.asTopicFilter("+");
  m.asTopicFilter("ä/ö/ü/+");
  m.asTopicFilter("/foo");
  m.asTopicFilter("/");
});

test("asTopicFilter: invalid filters", () => {
  const invalid = [
    "", // empty string
    "foo\u0000bar", // null character
    "foo/#/bar", // # not at the end
    "foo/#/#", // multiple #
    "foo/bar#", // # not alone in level
    "foo/ba+r", // + not alone in level
    "foo/+/bar+", // + not alone in level
    "foo/#/+", // # not at the end
    "foo/bar/#/baz", // # not at the end
    "foo/bar/#/+", // # not at the end
    "foo/bar+/#", // + not alone in level
    "foo/bar/#foo", // # not alone in level
    "foo/bar/fo#o", // # not alone in level
    "foo/bar/fo+o", // + not alone in level
  ];
  for (const f of invalid) {
    assertThrows(() => m.asTopicFilter(f));
  }
});

// asClientID
test("asClientID: valid IDs", () => {
  m.asClientID("client123");
  m.asClientID("client-foo_bar");
  m.asClientID("client.id");
  m.asClientID("äöüß@");
});

test("asClientID: invalid IDs", () => {
  const invalid = ["foo#bar", "foo+bar", "foo/bar", "#", "+", "/"];
  for (const id of invalid) {
    assertThrows(() => m.asClientID(id));
  }
});

test("serialize/deserialize ConnectPacket", () => {
  const w = new m.Writer();
  const packet: m.ConnectPacket = {
    type: m.ControlPacketType.Connect,
    client_id: m.asClientID("client1"),
    protocol_name: "MQTT",
    protocol_version: 5,
    clean_start: true,
    keepalive: 10 as m.Seconds,
    username: "user",
    password: "pass",
    will: {
      topic: m.asTopic("will/topic"),
      payload: "will message",
      qos: m.QoS.At_most_once_delivery,
      retain: false,
      properties: {
        will_delay_interval: 60 as m.Seconds,
        payload_format_indicator: m.PayloadFormatIndicator.UTF8,
        response_topic: m.asTopic("response/topic"),
        correlation_data: new DataReader(new Uint8Array([1, 2, 3])),
        user_properties: [
          { key: "key1", value: "value1" },
          { key: "key2", value: "value2" },
        ],
      },
    },
    properties: {
      authentication_data: new DataReader(new Uint8Array([1, 2, 3])),
      authentication_method: "authMethod",
      session_expiry_interval: 3600 as m.Seconds,
      receive_maximum: 100,
      maximum_packet_size: 1024,
      topic_alias_maximum: 10,
      request_response_information: true,
      request_problem_information: false,
      user_properties: [
        { key: "key1", value: "value1" },
        { key: "key2", value: "value2" },
      ],
    },
  };
  const buf = m.serializeConnectPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.Connect,
    flags: 0,
    length: buf.length - 3, // 3 bytes for fixed header
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize ConnAckPacket", () => {
  const w = new m.Writer();
  const packet: m.ConnAckPacket = {
    type: m.ControlPacketType.ConnAck,
    session_present: false,
    connect_reason_code: m.ConnectReasonCode.Server_moved,
    properties: {
      session_expiry_interval: 60 as m.Seconds,
      receive_maximum: 10,
      maximum_packet_size: 1024,
      topic_alias_maximum: 5,
      maximum_QoS: m.QoS.At_least_once_delivery,
      retain_available: true,
      assigned_client_id: m.asClientID("client1"),
      reason_string: "OK",
      user_properties: [{ key: "k", value: "v" }],
      wildcard_subscription_available: false,
      subscription_identifiers_available: false,
      shared_subscription_available: false,
      server_keep_alive: 60 as m.Seconds,
      response_information: m.asTopic("info"),
      server_reference: "ref",
      authentication_method: "auth",
      authentication_data: new DataReader(new Uint8Array([1, 2, 3])),
    },
  };
  const buf = m.serializeConnAckPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.ConnAck,
    flags: 0,
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize PublishPacket At_most_once_delivery", () => {
  const w = new m.Writer();
  const packet: m.PublishPacket = {
    type: m.ControlPacketType.Publish,
    topic: m.asTopic("foo/bar"),
    payload: "payload",
    retain: true,
    properties: {
      payload_format_indicator: m.PayloadFormatIndicator.UTF8,
      message_expiry_interval: 60 as m.Seconds,
      topic_alias: 1,
      response_topic: m.asTopic("response/topic"),
      correlation_data: new DataReader(new Uint8Array([1, 2, 3])),
      user_properties: [{ key: "k", value: "v" }],
      subscription_identifier: [1, 2, 3, 4, 5, 6, 7, 8, 9, 123],
      content_type: "text/plain",
    },
  };
  const buf = m.serializePublishPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.Publish,
    flags: 0b0001, // qos 0, retain true
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize PublishPacket At_least_once_delivery", () => {
  const w = new m.Writer();
  const packet: m.PublishPacket = {
    type: m.ControlPacketType.Publish,
    topic: m.asTopic("foo/bar"),
    payload: "payload",
    qos: m.QoS.At_least_once_delivery,
    retain: true,
    dup: true,
    packet_identifier: 42 as m.PacketIdentifier,
    properties: {
      payload_format_indicator: m.PayloadFormatIndicator.UTF8,
      message_expiry_interval: 60 as m.Seconds,
      topic_alias: 1,
      response_topic: m.asTopic("response/topic"),
      correlation_data: new DataReader(new Uint8Array([1, 2, 3])),
      user_properties: [{ key: "k", value: "v" }],
      subscription_identifier: [123],
      content_type: "text/plain",
    },
  };
  const buf = m.serializePublishPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.Publish,
    flags: 0b1011, // qos 1, retain true
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize PubAckPacket", () => {
  const w = new m.Writer();
  const packet: m.PubAckPacket = {
    type: m.ControlPacketType.PubAck,
    packet_identifier: 1 as m.PacketIdentifier,
    reason_code: m.PubAckReasonCode.Success,
    properties: {
      reason_string: "ok",
      user_properties: [{ key: "k", value: "v" }],
    },
  };
  const buf = m.serializePubAckPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.PubAck,
    flags: 0,
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize SubAckPacket", () => {
  const w = new m.Writer();
  const packet: m.SubAckPacket = {
    type: m.ControlPacketType.SubAck,
    packet_identifier: 1 as m.PacketIdentifier,
    reason_codes: [m.SubAckReasonCode.Granted_QoS_0],
    properties: {
      reason_string: "subscribed",
      user_properties: [{ key: "k", value: "v" }],
    },
  };
  const buf = m.serializeSubAckPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.SubAck,
    flags: 0,
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize UnsubAckPacket", () => {
  const w = new m.Writer();
  const packet: m.UnsubAckPacket = {
    type: m.ControlPacketType.UnsubAck,
    packet_identifier: 1 as m.PacketIdentifier,
    reason_codes: [m.UnsubAckReasonCode.Success],
    properties: {
      reason_string: "unsubscribed",
      user_properties: [{ key: "k", value: "v" }],
    },
  };
  const buf = m.serializeUnsubAckPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.UnsubAck,
    flags: 0,
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize DisconnectPacket", () => {
  const w = new m.Writer();
  const packet: m.DisconnectPacket = {
    type: m.ControlPacketType.Disconnect,
    reason_code: m.DisconnectReasonCode.Use_another_server,
    properties: {
      session_expiry_interval: 60 as m.Seconds,
      reason_string: "bye",
      user_properties: [{ key: "k", value: "v" }],
      server_reference: "ref",
    },
  };
  const buf = m.serializeDisconnectPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.Disconnect,
    flags: 0,
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize SubscribePacket", () => {
  const w = new m.Writer();
  const packet: m.SubscribePacket = {
    type: m.ControlPacketType.Subscribe,
    packet_identifier: 42 as m.PacketIdentifier,
    subscriptions: [
      {
        topic: m.asTopicFilter("sensors/+/temp"),
        qos: m.QoS.At_least_once_delivery,
        no_local: true,
        retain_handling:
          m.RetainHandling
            .Do_not_send_retained_messages_at_the_time_of_the_subscribe,
        retain_as_published: true,
      },
      {
        topic: m.asTopicFilter("#"),
      },
    ],
    properties: {
      subscription_identifier: 123,
      user_properties: [{ key: "k", value: "v" }],
    },
  };
  const buf = m.serializeSubscribePacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.Subscribe,
    flags: 2, // Subscribe fixed header flags must be 0b0010
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize UnsubscribePacket", () => {
  const w = new m.Writer();
  const packet: m.UnsubscribePacket = {
    type: m.ControlPacketType.Unsubscribe,
    packet_identifier: 7 as m.PacketIdentifier,
    topic_filters: [m.asTopicFilter("foo/bar"), m.asTopicFilter("sensors/#")],
    properties: {
      user_properties: [{ key: "x", value: "y" }],
    },
  };
  const buf = m.serializeUnsubscribePacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.Unsubscribe,
    flags: 2, // Unsubscribe fixed header flags must be 0b0010
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("serialize/deserialize AuthPacket", () => {
  const w = new m.Writer();
  const packet: m.AuthPacket = {
    type: m.ControlPacketType.Auth,
    reason_code: m.AuthReasonCode.Continue_authentication,
    properties: {
      authentication_method: "SCRAM-SHA-256",
      authentication_data: new DataReader(
        new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      ),
      reason_string: "continue",
      user_properties: [{ key: "k", value: "v" }],
    },
  };
  const buf = m.serializeAuthPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  assertEquals(h, {
    type: m.ControlPacketType.Auth,
    flags: 0,
    length: buf.length - 2,
  });
  const result = m.deserializePacket(h, r);
  assertEquals(result, packet);
});

test("PingReq and PingResp are valid pre-serialized constants", () => {
  // PingReq
  assertEquals(m.PingReqMessage.length, 2);
  assertEquals((m.PingReqMessage[0] ?? 0) >> 4, m.ControlPacketType.PingReq);
  assertEquals(m.PingReqMessage[1], 0);

  // PingResp
  assertEquals(m.PingRespMessage.length, 2);
  assertEquals((m.PingRespMessage[0] ?? 0) >> 4, m.ControlPacketType.PingResp);
  assertEquals(m.PingRespMessage[1], 0);

  // Smoke-test roundtrip deserialization via readFixedHeader
  const r = new DataReader(m.PingReqMessage);
  const h = mustReadFixedHeader(r);
  assertEquals(h.type, m.ControlPacketType.PingReq);
  assertEquals(h.flags, 0);
  assertEquals(h.length, 0);
});

test("deserialize: reject malformed variable byte integer", () => {
  const r = new DataReader(
    new Uint8Array([0x10, 0xff, 0xff, 0xff, 0xff, 0xff]),
  );
  assertThrows(() => m.readFixedHeader(r), Error, "Malformed");
});

test("deserialize: readFixedHeader returns undefined for incomplete length", () => {
  const r = new DataReader(new Uint8Array([0x10, 0x80]));
  assertEquals(m.readFixedHeader(r), undefined);
});

test("deserialize: reject invalid protocol name", () => {
  // CONNECT with protocol name "XXXX" instead of "MQTT"
  const r = new DataReader(
    new Uint8Array([
      0x10, 0x0c, 0x00, 0x04, 0x58, 0x58, 0x58, 0x58, 0x05, 0x02, 0x00, 0x00,
      0x00, 0x00,
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "protocol_name");
});

test("deserialize: reject invalid protocol version", () => {
  // CONNECT with protocol version 4 (MQTT 3.1.1)
  const r = new DataReader(
    new Uint8Array([
      0x10, 0x0c, 0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04, 0x02, 0x00, 0x00,
      0x00, 0x00,
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "protocol_version");
});

test("deserialize: reject CONNECT with reserved flag bit set", () => {
  // CONNECT with flags 0x03 (reserved bit 0 set)
  const r = new DataReader(
    new Uint8Array([
      0x10, 0x0c, 0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x05, 0x03, 0x00, 0x00,
      0x00, 0x00,
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "reserved");
});

test("deserialize: reject invalid fixed-header flags", () => {
  const w = new m.Writer();
  const validPackets: Uint8Array[] = [
    m.serializeConnAckPacket({ type: m.ControlPacketType.ConnAck }, w),
    m.serializePubAckPacket(
      {
        type: m.ControlPacketType.PubAck,
        packet_identifier: 1 as m.PacketIdentifier,
      },
      w,
    ),
    m.serializePubRecPacket(
      {
        type: m.ControlPacketType.PubRec,
        packet_identifier: 1 as m.PacketIdentifier,
      },
      w,
    ),
    m.serializePubRelPacket(
      {
        type: m.ControlPacketType.PubRel,
        packet_identifier: 1 as m.PacketIdentifier,
      },
      w,
    ),
    m.serializePubCompPacket(
      {
        type: m.ControlPacketType.PubComp,
        packet_identifier: 1 as m.PacketIdentifier,
      },
      w,
    ),
    m.serializeUnsubscribePacket(
      {
        type: m.ControlPacketType.Unsubscribe,
        packet_identifier: 1 as m.PacketIdentifier,
        topic_filters: [m.asTopicFilter("a/b")],
      },
      w,
    ),
    m.serializeDisconnectPacket({ type: m.ControlPacketType.Disconnect }, w),
    m.serializeAuthPacket({ type: m.ControlPacketType.Auth }, w),
    m.PingReqMessage,
    m.PingRespMessage,
  ];
  for (const packet of validPackets) {
    const buf = packet.slice();
    buf[0] = ((buf[0] ?? 0) & 0xf0) | 0x0f;
    const r = new DataReader(buf);
    const h = mustReadFixedHeader(r);
    assertThrows(() => m.deserializePacket(h, r));
  }
});

test("deserialize: reject PUBLISH with QoS 3", () => {
  // PUBLISH, flags 0b0110 (QoS 3), topic "a"
  const r = new DataReader(new Uint8Array([0x36, 0x03, 0x00, 0x01, 0x61]));
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "QoS");
});

test("deserialize: reject PUBLISH with Topic Alias 0", () => {
  // PUBLISH, topic "a", properties: Topic Alias (0x23) = 0
  const r = new DataReader(
    new Uint8Array([0x30, 0x07, 0x00, 0x01, 0x61, 0x03, 0x23, 0x00, 0x00]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "Topic Alias");
});

test("deserialize: reject unknown property identifier", () => {
  // PUBLISH, topic "a", properties: one unknown property (id 0x2F).
  // 0x30 PUBLISH qos0 | 0x05 remaining | 0x0001 "a" | 0x01 props len | 0x2F
  const r = new DataReader(
    new Uint8Array([0x30, 0x05, 0x00, 0x01, 0x61, 0x01, 0x2f]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(
    () => m.deserializePacket(h, r),
    Error,
    "Unknown property identifier",
  );
});

test("deserialize: reject reserved packet type", () => {
  const r = new DataReader(new Uint8Array([0x00, 0x00]));
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r));
});

test("deserialize: reject SubAck with non-zero flags", () => {
  // SUBACK (type 9) with all fixed-header flag bits set.
  const r = new DataReader(new Uint8Array([0x9f, 0x03, 0x00, 0x01, 0x00]));
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "flags");
});

test("deserialize: reject UnsubAck with non-zero flags", () => {
  // UNSUBACK (type 11) with all fixed-header flag bits set.
  const r = new DataReader(new Uint8Array([0xbf, 0x03, 0x00, 0x01, 0x00]));
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "flags");
});

test("deserialize: reject packet identifier 0", () => {
  // PUBACK with packet identifier 0.
  const pubAck = new DataReader(new Uint8Array([0x40, 0x02, 0x00, 0x00]));
  const pubAckHeader = mustReadFixedHeader(pubAck);
  assertThrows(
    () => m.deserializePacket(pubAckHeader, pubAck),
    Error,
    "Packet Identifier",
  );

  // SUBSCRIBE with packet identifier 0.
  const subscribe = new DataReader(
    new Uint8Array([
      0x82,
      0x07,
      0x00,
      0x00, // packet identifier 0
      0x00, // properties length
      0x00,
      0x01,
      0x61, // topic filter "a"
      0x00, // options
    ]),
  );
  const subscribeHeader = mustReadFixedHeader(subscribe);
  assertThrows(
    () => m.deserializePacket(subscribeHeader, subscribe),
    Error,
    "Packet Identifier",
  );
});

test("deserialize: reject SUBSCRIBE with QoS 3 option", () => {
  const r = new DataReader(
    new Uint8Array([
      0x82,
      0x07,
      0x00,
      0x01,
      0x00,
      0x00,
      0x01,
      0x61,
      0x03, // options: QoS 3
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "QoS");
});

test("deserialize: reject SUBSCRIBE with reserved option bits", () => {
  const r = new DataReader(
    new Uint8Array([
      0x82,
      0x07,
      0x00,
      0x01,
      0x00,
      0x00,
      0x01,
      0x61,
      0xc0, // reserved bits 6-7 set
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "reserved");
});

test("deserialize: reject CONNECT Will QoS without Will Flag", () => {
  const r = new DataReader(
    new Uint8Array([
      0x10,
      0x0d,
      0x00,
      0x04,
      0x4d,
      0x51,
      0x54,
      0x54, // "MQTT"
      0x05, // protocol version 5
      0x0a, // Will QoS bit set, Will Flag clear
      0x00,
      0x00, // keepalive
      0x00, // properties
      0x00,
      0x00, // empty client id
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "Will");
});

test("deserialize: reject CONNECT password without username", () => {
  const r = new DataReader(
    new Uint8Array([
      0x10,
      0x10,
      0x00,
      0x04,
      0x4d,
      0x51,
      0x54,
      0x54, // "MQTT"
      0x05, // protocol version 5
      0x42, // Password Flag set, User Name Flag clear
      0x00,
      0x00, // keepalive
      0x00, // properties
      0x00,
      0x00, // empty client id
      0x00,
      0x01,
      0x78, // password "x"
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "Password");
});

test("deserialize: reject duplicate property", () => {
  // PUBLISH topic "a" with two Content Type (0x03) properties.
  const r = new DataReader(
    new Uint8Array([
      0x30,
      0x0c,
      0x00,
      0x01,
      0x61,
      0x08, // properties length
      0x03,
      0x00,
      0x01,
      0x62, // content type "b"
      0x03,
      0x00,
      0x01,
      0x62, // content type "b" again
    ]),
  );
  const h = mustReadFixedHeader(r);
  assertThrows(() => m.deserializePacket(h, r), Error, "Duplicate");
});

test("serialize: reject UTF-8 string larger than 65535 bytes", () => {
  const w = new m.Writer();
  assertThrows(
    () => {
      w.addUTF8String("a".repeat(65536));
    },
    Error,
    "65535",
  );
});

test("serialize: accept UTF-8 string of exactly 65535 bytes", () => {
  const value = "a".repeat(65535);
  const w = new m.Writer();
  w.addUTF8String(value);
  const r = new DataReader(w.getBufferView().subarray(m.maxFixedHeaderSize));
  assertEquals(r.getUint16(), 65535);
  assertEquals(r.getUTF8String(65535), value);
});

test("Client.subscribe/unsubscribe throw when not connected", async () => {
  const client = new m.Client(
    "mqtt://127.0.0.1:1",
    {},
    { reconnectTime: 0 as m.Milliseconds },
  );
  await assertRejects(
    () =>
      client.subscribe({
        subscriptions: [{ topic: m.asTopicFilter("a/#") }],
      }),
    Error,
    "not connected",
  );
  await assertRejects(
    () => client.unsubscribe({ topic_filters: [m.asTopicFilter("a/#")] }),
    Error,
    "not connected",
  );
  await client.close();
});

test("serialize: reject password without username", () => {
  const w = new m.Writer();
  assertThrows(() =>
    m.serializeConnectPacket(
      {
        type: m.ControlPacketType.Connect,
        password: "secret",
      },
      w,
    ),
  );
});

test("serialize: reject authentication_data without authentication_method", () => {
  const w = new m.Writer();
  const data = new Uint8Array([1]);
  assertThrows(() =>
    m.serializeConnectPacket(
      {
        type: m.ControlPacketType.Connect,
        properties: { authentication_data: data },
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeConnAckPacket(
      {
        type: m.ControlPacketType.ConnAck,
        properties: { authentication_data: data },
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeAuthPacket(
      {
        type: m.ControlPacketType.Auth,
        properties: { authentication_data: data },
      },
      w,
    ),
  );
});

test("serialize: reject ConnAck server_reference with wrong reason", () => {
  const w = new m.Writer();
  assertThrows(() =>
    m.serializeConnAckPacket(
      {
        type: m.ControlPacketType.ConnAck,
        connect_reason_code: m.ConnectReasonCode.Success,
        properties: { server_reference: "ref" },
      },
      w,
    ),
  );
});

test("serialize: enforce PUBLISH packet_identifier rules", () => {
  const w = new m.Writer();
  const topic = m.asTopic("a/b");
  // packet_identifier is forbidden for QoS 0
  assertThrows(() =>
    m.serializePublishPacket(
      {
        type: m.ControlPacketType.Publish,
        topic,
        packet_identifier: 5 as m.PacketIdentifier,
      },
      w,
    ),
  );
  // packet_identifier is required for QoS 1
  assertThrows(() =>
    m.serializePublishPacket(
      {
        type: m.ControlPacketType.Publish,
        topic,
        qos: m.QoS.At_least_once_delivery,
      },
      w,
    ),
  );
});

test("serialize: reject Topic Alias 0", () => {
  const w = new m.Writer();
  assertThrows(() =>
    m.serializePublishPacket(
      {
        type: m.ControlPacketType.Publish,
        topic: m.asTopic("a/b"),
        properties: { topic_alias: 0 },
      },
      w,
    ),
  );
});

test("serialize: enforce maximum_packet_size including fixed header", () => {
  const w = new m.Writer();
  w.maximumPacketSize = 5;
  assertThrows(() =>
    m.serializePublishPacket(
      {
        type: m.ControlPacketType.Publish,
        topic: m.asTopic("a/b"),
        payload: "hello world",
      },
      w,
    ),
  );
});

test("Writer: maximumPacketSize setter", () => {
  const w = new m.Writer();
  w.maximumPacketSize = 0;
  assertEquals(w.maximumPacketSize, 268_435_455);
  w.maximumPacketSize = undefined;
  assertEquals(w.maximumPacketSize, 268_435_455);
  assertThrows(() => {
    w.maximumPacketSize = -1;
  });
  assertThrows(() => {
    w.maximumPacketSize = 268_435_456;
  });
});

test("serialize: reject empty subscriptions / reason codes", () => {
  const w = new m.Writer();
  assertThrows(() =>
    m.serializeSubscribePacket(
      {
        type: m.ControlPacketType.Subscribe,
        packet_identifier: 1 as m.PacketIdentifier,
        subscriptions: [],
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeSubAckPacket(
      {
        type: m.ControlPacketType.SubAck,
        packet_identifier: 1 as m.PacketIdentifier,
        reason_codes: [],
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeUnsubscribePacket(
      {
        type: m.ControlPacketType.Unsubscribe,
        packet_identifier: 1 as m.PacketIdentifier,
        topic_filters: [],
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeUnsubAckPacket(
      {
        type: m.ControlPacketType.UnsubAck,
        packet_identifier: 1 as m.PacketIdentifier,
        reason_codes: [],
      },
      w,
    ),
  );
});

test("serialize/deserialize ConnAck with falsy properties", () => {
  const w = new m.Writer();
  const packet: m.ConnAckPacket = {
    type: m.ControlPacketType.ConnAck,
    properties: {
      maximum_QoS: m.QoS.At_most_once_delivery,
      retain_available: false,
      topic_alias_maximum: 0,
      server_keep_alive: 0 as m.Seconds,
    },
  };
  const buf = m.serializeConnAckPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  const result = m.deserializePacket(h, r) as m.ConnAckPacket;
  assertEquals(result.properties?.maximum_QoS, m.QoS.At_most_once_delivery);
  assertEquals(result.properties?.retain_available, false);
  assertEquals(result.properties?.topic_alias_maximum, 0);
  assertEquals(result.properties?.server_keep_alive, 0);
});

test("serialize/deserialize ConnectPacket with binary will payload", () => {
  const w = new m.Writer();
  const payload = new Uint8Array([0x00, 0xff, 0xfe, 0x80]);
  const packet: m.ConnectPacket = {
    type: m.ControlPacketType.Connect,
    client_id: m.asClientID("client1"),
    will: {
      topic: m.asTopic("will/topic"),
      payload,
    },
  };
  const buf = m.serializeConnectPacket(packet, w);
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  const result = m.deserializePacket(h, r) as m.ConnectPacket;
  assert(result.will);
  assert(result.will.payload instanceof DataReader);
  assertEquals(result.will.payload.asUint8Array(), payload);
});

test("serialize dispatch for remaining packet types", () => {
  const w = new m.Writer();
  assertEquals(
    m.serialize({ type: m.ControlPacketType.Disconnect }, w),
    m.serializeDisconnectPacket({ type: m.ControlPacketType.Disconnect }, w),
  );
  assertEquals(
    m.serialize({ type: m.ControlPacketType.Auth }, w),
    m.serializeAuthPacket({ type: m.ControlPacketType.Auth }, w),
  );
  assertEquals(
    m.serialize({ type: m.ControlPacketType.PingReq }, w),
    m.PingReqMessage,
  );
  assertEquals(
    m.serialize({ type: m.ControlPacketType.PingResp }, w),
    m.PingRespMessage,
  );
});

test("DeserializeStream reassembles packets split across chunks", async () => {
  const ts = new TransformStream<Uint8Array, m.AllPacket>(
    new m.DeserializeStream(),
  );
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(m.PingReqMessage.slice(0, 1));
      controller.enqueue(m.PingReqMessage.slice(1));
      controller.close();
    },
  });

  const reader = source.pipeThrough(ts).getReader();

  const { value, done } = await reader.read();
  assert(!done);
  assertEquals(value, { type: m.ControlPacketType.PingReq });

  const end = await reader.read();
  assert(end.done);
});

test("the client batches publishes without committing aliases for failed packets", async () => {
  const packets: m.AllPacket[] = [];
  let writeCount = 0;
  let sendPacket: ((bytes: Uint8Array) => void) | undefined;
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            sendPacket = (bytes) => {
              controller.enqueue(bytes);
            };
            controller.enqueue(
              m.serializeConnAckPacket(
                {
                  properties: {
                    topic_alias_maximum: 2,
                    maximum_packet_size: 30,
                  },
                },
                new m.Writer(),
              ),
            );
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            writeCount++;
            const reader = new DataReader(bytes);
            while (reader.hasMoreData) {
              const packet = m.deserializePacket(
                mustReadFixedHeader(reader),
                reader,
              );
              packets.push(packet);
            }
          },
        }),
      });
    },
  );
  try {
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
    const topic = m.asTopic("a");
    await assertRejects(
      () => client.publish({ topic, payload: "x".repeat(100) }),
      Error,
      "too large",
    );
    const writesBefore = writeCount;
    await Promise.all(
      Array.from({ length: 100 }, () =>
        client.publish({ topic, payload: "bulk" }),
      ),
    );
    assertEquals(writeCount - writesBefore, 1);
    await client.publishMany(
      ["b", "a", "c", "b"].map((item) => ({
        topic: m.asTopic(item),
        payload: item,
      })),
    );
    assertEquals(writeCount - writesBefore, 2);
    assertEquals(
      packets
        .slice(1)
        .map((packet) =>
          packet.type === m.ControlPacketType.Publish
            ? [packet.topic, packet.properties?.topic_alias]
            : undefined,
        ),
      [
        ["a", 1],
        ...Array.from({ length: 99 }, () => ["", 1]),
        ["b", 2],
        ["", 1],
        ["c", 2],
        ["b", 1],
      ],
    );

    for (const qos of [
      m.QoS.At_least_once_delivery,
      m.QoS.Exactly_once_delivery,
    ]) {
      const publish = { topic, qos };
      const subscription = {
        subscriptions: [{ topic: m.asTopicFilter("a"), qos }],
      };
      await assertRejects(
        () => {
          // @ts-expect-error The public client type accepts only QoS 0.
          return client.publish(publish);
        },
        Error,
        "only supports QoS 0",
      );
      await assertRejects(
        () => {
          // @ts-expect-error Batch publishes follow the same QoS restriction.
          return client.publishMany([publish]);
        },
        Error,
        "only supports QoS 0",
      );
      await assertRejects(
        () => {
          // @ts-expect-error Client subscriptions can only request QoS 0.
          return client.subscribe(subscription);
        },
        Error,
        "only supports QoS 0",
      );
      assertThrows(
        () => {
          // @ts-expect-error The client's Will is restricted to QoS 0.
          return new m.Client("ws://broker.invalid", { will: publish });
        },
        Error,
        "only supports QoS 0",
      );
    }
    assertEquals(writeCount - writesBefore, 2);

    const stream = client.readable;
    assert(sendPacket);
    sendPacket(
      m.serializePublishPacket(
        {
          topic,
          qos: m.QoS.At_least_once_delivery,
          packet_identifier: 1 as m.PacketIdentifier,
        },
        new m.Writer(),
      ),
    );
    const events = await Array.fromAsync(stream);
    assertEquals(
      events.map((event) => event.type),
      [m.CustomPacketType.Error, m.CustomPacketType.ConnectionClosed],
    );
    assertEquals(packets.at(-1), {
      type: m.ControlPacketType.Disconnect,
      reason_code: m.DisconnectReasonCode.QoS_not_supported,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

test("MQTT properties write their variable length in an exact-size buffer", () => {
  for (const size of [0, 127, 128, 16_384]) {
    const data = new Uint8Array(size).fill(0xa6);
    const writer = new m.Writer({
      bufferSize:
        m.maxFixedHeaderSize +
        new m.Writer().lengthVariableByteInteger(size) +
        size,
      automaticallyExtendBuffer: false,
    });
    writer.addProperties(data, (target) => {
      target.addArray(data);
    });
    const packet = writer.finalizeMessage(m.ControlPacketType.Publish, 0);
    const reader = new DataReader(packet);
    const header = mustReadFixedHeader(reader);
    const prefix =
      size < 128 ? [size] : size === 128 ? [0x80, 1] : [0x80, 0x80, 1];
    assertEquals(header.length, prefix.length + size);
    assertEquals([...reader.getUint8Array(prefix.length)], prefix);
    assertEquals(reader.getUint8Array(size), data);
  }
});

test("the client rejects denied subscriptions and stops sending on a duplicate CONNACK", async () => {
  const wire: m.ControlPacketType[] = [];
  const connAck = m.serializeConnAckPacket({}, new m.Writer());
  const disconnect = Promise.withResolvers<undefined>();
  let send: ((bytes: Uint8Array) => void) | undefined;
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            send = (bytes) => {
              controller.enqueue(bytes);
            };
            send(connAck);
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const reader = new DataReader(bytes);
            while (reader.hasMoreData) {
              const packet = m.deserializePacket(
                mustReadFixedHeader(reader),
                reader,
              );
              wire.push(packet.type);
              if (packet.type === m.ControlPacketType.Subscribe) {
                const reason_codes = packet.subscriptions.map((sub) =>
                  sub.topic === "allow"
                    ? m.SubAckReasonCode.Granted_QoS_0
                    : m.SubAckReasonCode.Not_authorized,
                );
                send?.(
                  m.serializeSubAckPacket(
                    {
                      packet_identifier: packet.packet_identifier,
                      reason_codes,
                    },
                    new m.Writer(),
                  ),
                );
              }
              if (packet.type === m.ControlPacketType.Disconnect)
                return disconnect.promise;
            }
          },
        }),
      });
    },
  );
  try {
    const client = new m.Client(
      "ws://mock.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    try {
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      const denied = { topic: m.asTopicFilter("deny") };
      await assertRejects(
        () => client.subscribe({ subscriptions: [denied] }),
        Error,
        "rejected all subscriptions",
      );
      const ack = await client.subscribe({
        subscriptions: [denied, { topic: m.asTopicFilter("allow") }],
      });
      assertEquals(ack.reason_codes, [
        m.SubAckReasonCode.Not_authorized,
        m.SubAckReasonCode.Granted_QoS_0,
      ]);
      assert(send);
      send(connAck);
      assertEquals(
        (await deadline(reader.read(), 500)).value?.type,
        m.CustomPacketType.Error,
      );
      await assertRejects(
        () => client.publish({ topic: m.asTopic("late") }),
        Error,
        "not connected",
      );
      disconnect.resolve(undefined);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      assert((await reader.read()).done);
      assertEquals(wire, [
        m.ControlPacketType.Connect,
        m.ControlPacketType.Subscribe,
        m.ControlPacketType.Subscribe,
        m.ControlPacketType.Disconnect,
      ]);
    } finally {
      disconnect.resolve(undefined);
      reader.releaseLock();
      await client.close();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

test("MQTT rejects truncated packets, invalid flags and trailing packet bytes", async () => {
  function read(...chunks: Uint8Array[]) {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    return Array.fromAsync(
      source.pipeThrough(new TransformStream(new m.DeserializeStream())),
    );
  }
  await assertRejects(
    () => read(Uint8Array.of(0xd0)),
    Error,
    "Incomplete MQTT packet",
  );
  await assertRejects(() => read(Uint8Array.of(0xd0, 0x01, 0x00)), Error);
  await assertRejects(
    () => read(Uint8Array.of(0x21, 0x03, 0x00, 0x00, 0x00)),
    Error,
  );
});

test("Client rejects empty topic without topic_alias even when topic aliases are enabled", async () => {
  const packets: m.AllPacket[] = [];
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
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
            const reader = new DataReader(bytes);
            while (reader.hasMoreData) {
              packets.push(
                m.deserializePacket(mustReadFixedHeader(reader), reader),
              );
            }
          },
        }),
      });
    },
  );
  try {
    const mapper = new m.TopicAliasMapper();
    mapper.maximum = 4;
    assertEquals(mapper.previewPublish(""), undefined);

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
      () => client.publish({ topic: "" as m.Topic, payload: "bad" }),
      Error,
      "topic cannot be empty",
    );
    await client.publish({ topic: m.asTopic("valid"), payload: "ok" });
    const publishes = packets.filter(
      (p): p is m.PublishPacket => p.type === m.ControlPacketType.Publish,
    );
    assertEquals(publishes.length, 1);
    assertEquals(publishes[0]?.topic, "valid");
    assertEquals(publishes[0]?.properties?.topic_alias, 1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("Client.publishMany stops queuing packets after the first error", async () => {
  const publishedTopics: string[] = [];
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(m.serializeConnAckPacket({}, new m.Writer()));
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const reader = new DataReader(bytes);
            while (reader.hasMoreData) {
              const packet = m.deserializePacket(
                mustReadFixedHeader(reader),
                reader,
              );
              if (packet.type === m.ControlPacketType.Publish) {
                publishedTopics.push(packet.topic);
              }
            }
          },
        }),
      });
    },
  );
  try {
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
        client.publishMany([
          { topic: m.asTopic("first"), payload: "1" },
          { topic: "" as m.Topic, payload: "invalid" },
          { topic: m.asTopic("third"), payload: "3" },
        ]),
      Error,
      "topic cannot be empty",
    );
    // Wait for any already-queued microtask flush to finish.
    await client.publish({ topic: m.asTopic("after"), payload: "4" });
    assertEquals(publishedTopics, ["first", "after"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("Client saves assigned_client_id when client_id is an empty string", async () => {
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              m.serializeConnAckPacket(
                {
                  properties: {
                    assigned_client_id: m.asClientID("broker-assigned-1"),
                  },
                },
                new m.Writer(),
              ),
            );
          },
        }),
        writable: new WritableStream<Uint8Array>(),
      });
    },
  );
  try {
    await using client = new m.Client(
      "ws://broker.invalid",
      { client_id: "" as m.ClientID },
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    reader.releaseLock();
    assertEquals(client.connectPacket.client_id, "broker-assigned-1");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("Client.close does not emit ConnectionClosed when broker closes on DISCONNECT", async () => {
  let closeReadable: (() => void) | undefined;
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            closeReadable = () => {
              controller.close();
            };
            controller.enqueue(m.serializeConnAckPacket({}, new m.Writer()));
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const reader = new DataReader(bytes);
            while (reader.hasMoreData) {
              const packet = m.deserializePacket(
                mustReadFixedHeader(reader),
                reader,
              );
              if (packet.type === m.ControlPacketType.Disconnect) {
                // Broker closes the stream immediately before write resolves.
                closeReadable?.();
              }
            }
          },
        }),
      });
    },
  );
  try {
    const client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: 10 as m.Milliseconds },
    );
    const stream = client.readable;
    const reader = stream.getReader();
    assertEquals(
      (await reader.read()).value?.type,
      m.ControlPacketType.ConnAck,
    );
    const closePromise = client.close();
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
  } finally {
    vi.unstubAllGlobals();
  }
});

test("Client treats permanent Will and Server_moved CONNACK refusals as non-retryable", async () => {
  const permanentCodes = [
    m.ConnectReasonCode.Topic_Name_invalid,
    m.ConnectReasonCode.Payload_format_invalid,
    m.ConnectReasonCode.Retain_not_supported,
    m.ConnectReasonCode.QoS_not_supported,
    m.ConnectReasonCode.Server_moved,
  ];
  for (const code of permanentCodes) {
    let attempts = 0;
    vi.stubGlobal(
      "WebSocketStream",
      class {
        opened = Promise.resolve({
          readable: new ReadableStream<Uint8Array>({
            start(controller) {
              attempts++;
              controller.enqueue(
                m.serializeConnAckPacket(
                  { connect_reason_code: code },
                  new m.Writer(),
                ),
              );
            },
          }),
          writable: new WritableStream<Uint8Array>(),
        });
      },
    );
    try {
      const client = new m.Client(
        "ws://broker.invalid",
        {},
        { reconnectTime: 10 as m.Milliseconds },
      );
      const events = await Array.fromAsync(client.readable);
      assertEquals(attempts, 1);
      assertEquals(
        events.map((e) => e.type),
        [m.ControlPacketType.ConnAck, m.CustomPacketType.ConnectionRefused],
      );
      await client.close();
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

test("Client rejects unexpected AUTH packet without authentication_method and guards auth() while closing", async () => {
  const sent: m.AllPacket[] = [];
  let send: ((bytes: Uint8Array) => void) | undefined;
  const holdDisconnect = Promise.withResolvers<undefined>();
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            send = (bytes) => {
              controller.enqueue(bytes);
            };
            controller.enqueue(m.serializeConnAckPacket({}, new m.Writer()));
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const reader = new DataReader(bytes);
            while (reader.hasMoreData) {
              const packet = m.deserializePacket(
                mustReadFixedHeader(reader),
                reader,
              );
              sent.push(packet);
              if (packet.type === m.ControlPacketType.Disconnect) {
                return holdDisconnect.promise;
              }
            }
          },
        }),
      });
    },
  );
  try {
    const client = new m.Client(
      "ws://broker.invalid",
      {},
      { reconnectTime: null },
    );
    const reader = client.readable.getReader();
    try {
      assertEquals(
        (await reader.read()).value?.type,
        m.ControlPacketType.ConnAck,
      );
      assert(send);
      send(
        m.serializeAuthPacket(
          { reason_code: m.AuthReasonCode.Re_authenticate },
          new m.Writer(),
        ),
      );
      assertEquals(
        (await deadline(reader.read(), 500)).value?.type,
        m.CustomPacketType.Error,
      );
      await assertRejects(
        () => client.auth({ reason_code: m.AuthReasonCode.Success }),
        Error,
        "not connected",
      );
      holdDisconnect.resolve(undefined);
      assertEquals(
        (await reader.read()).value?.type,
        m.CustomPacketType.ConnectionClosed,
      );
      assert((await reader.read()).done);
      assertEquals(sent.at(-1), {
        type: m.ControlPacketType.Disconnect,
        reason_code: m.DisconnectReasonCode.Protocol_Error,
      });
    } finally {
      holdDisconnect.resolve(undefined);
      reader.releaseLock();
      await client.close();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

test("connectLowLevel strips IPv6 brackets for TCP and TLS URLs", async () => {
  const { default: net } = await import("node:net");
  const { default: tls } = await import("node:tls");
  const hosts: string[] = [];
  const netSpy = vi
    .spyOn(net, "connect")
    .mockImplementation((options: unknown) => {
      hosts.push((options as { host: string }).host);
      throw new Error("stop-tcp");
    });
  const tlsSpy = vi
    .spyOn(tls, "connect")
    .mockImplementation((_port: unknown, host: unknown) => {
      hosts.push(String(host));
      throw new Error("stop-tls");
    });
  try {
    await assertRejects(
      () => m.connectLowLevel("mqtt://[::1]:1883"),
      Error,
      "stop-tcp",
    );
    await assertRejects(
      () => m.connectLowLevel("mqtts://[::1]:8883"),
      Error,
      "stop-tls",
    );
    assertEquals(hosts, ["::1", "::1"]);
  } finally {
    netSpy.mockRestore();
    tlsSpy.mockRestore();
  }
});
