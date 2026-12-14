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

function deserializeChunks(...chunks: Uint8Array[]): Promise<m.AllPacket[]> {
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
  assertThrows(
    () => m.readFixedHeader(r),
    Error,
    "Unknown control packet type",
  );
  assertEquals(r.pos, 0);

  const singleByte = new DataReader(new Uint8Array([0x00]));
  assertThrows(
    () => m.readFixedHeader(singleByte),
    Error,
    "Unknown control packet type",
  );
  assertEquals(singleByte.pos, 0);

  assertThrows(() =>
    m.deserializePacket(
      { type: m.ControlPacketType.Reserved, flags: 0, length: 0 },
      new DataReader(new Uint8Array()),
    ),
  );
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

test("deserialize: allow CONNECT password without username (MQTT 5.0)", () => {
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
  const packet = m.deserializePacket(h, r) as m.ConnectPacket;
  assertEquals(packet.username, undefined);
  assertEquals(packet.password, "x");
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

test("serialize/deserialize: allow CONNECT password without username (MQTT 5.0)", () => {
  const w = new m.Writer();
  const buf = m.serializeConnectPacket(
    {
      type: m.ControlPacketType.Connect,
      password: "secret",
    },
    w,
  );
  const r = new DataReader(buf);
  const h = mustReadFixedHeader(r);
  const result = m.deserializePacket(h, r) as m.ConnectPacket;
  assertEquals(result.username, undefined);
  assertEquals(result.password, "secret");

  const binPassword = new Uint8Array([0x00, 0x01, 0xff]);
  const binBuf = m.serializeConnectPacket(
    {
      type: m.ControlPacketType.Connect,
      password: binPassword,
    },
    w,
  );
  const r2 = new DataReader(binBuf);
  const h2 = mustReadFixedHeader(r2);
  const result2 = m.deserializePacket(h2, r2) as m.ConnectPacket;
  assertEquals(result2.username, undefined);
  assertEquals(result2.password, binPassword);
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
  assertEquals(w.maximumPacketSize, 268_435_460);
  w.maximumPacketSize = 0;
  assertEquals(w.maximumPacketSize, 268_435_460);
  w.maximumPacketSize = undefined;
  assertEquals(w.maximumPacketSize, 268_435_460);
  w.maximumPacketSize = 268_435_460;
  assertEquals(w.maximumPacketSize, 268_435_460);
  w.maximumPacketSize = 0x7fff_ffff;
  assertEquals(w.maximumPacketSize, 268_435_460);
  w.maximumPacketSize = 0xffff_ffff;
  assertEquals(w.maximumPacketSize, 268_435_460);
  w.maximumPacketSize = 1024;
  assertEquals(w.maximumPacketSize, 1024);
  assertThrows(() => {
    w.maximumPacketSize = -1;
  });
  assertThrows(() => {
    w.maximumPacketSize = 0x1_0000_0000;
  });
  assertThrows(() => {
    w.maximumPacketSize = 1.5;
  });
  assertThrows(() => {
    w.maximumPacketSize = Number.NaN;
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
        protocol: "mqtt",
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
      reason_code: m.DisconnectReasonCode.Protocol_Error,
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
        protocol: "mqtt",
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
              if (packet.type === m.ControlPacketType.Disconnect) {
                return disconnect.promise;
              }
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
  await assertRejects(
    () => deserializeChunks(Uint8Array.of(0xd0)),
    Error,
    "Incomplete MQTT packet",
  );
  await assertRejects(
    () => deserializeChunks(Uint8Array.of(0xd0, 0x01, 0x00)),
    Error,
  );
  await assertRejects(
    () => deserializeChunks(Uint8Array.of(0x21, 0x03, 0x00, 0x00, 0x00)),
    Error,
  );
});

test("Client rejects empty topic without topic_alias even when topic aliases are enabled", async () => {
  const packets: m.AllPacket[] = [];
  vi.stubGlobal(
    "WebSocketStream",
    class {
      opened = Promise.resolve({
        protocol: "mqtt",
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
        protocol: "mqtt",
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
        protocol: "mqtt",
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
        protocol: "mqtt",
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
          protocol: "mqtt",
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
        protocol: "mqtt",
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
    .mockImplementation((options: unknown) => {
      hosts.push((options as { host: string }).host);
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

test("serialize/deserialize: maximum_packet_size accepts full uint32 range", () => {
  const w = new m.Writer();
  for (const maxSize of [268_435_460, 0x7fff_ffff, 0xffff_ffff]) {
    const connectBuf = m.serializeConnectPacket(
      { properties: { maximum_packet_size: maxSize } },
      w,
    );
    const cr = new DataReader(connectBuf);
    const connectRes = m.deserializePacket(
      mustReadFixedHeader(cr),
      cr,
    ) as m.ConnectPacket;
    assertEquals(connectRes.properties?.maximum_packet_size, maxSize);

    const connAckBuf = m.serializeConnAckPacket(
      { properties: { maximum_packet_size: maxSize } },
      w,
    );
    const ar = new DataReader(connAckBuf);
    const connAckRes = m.deserializePacket(
      mustReadFixedHeader(ar),
      ar,
    ) as m.ConnAckPacket;
    assertEquals(connAckRes.properties?.maximum_packet_size, maxSize);
  }

  assertThrows(() =>
    m.serializeConnectPacket({ properties: { maximum_packet_size: 0 } }, w),
  );
  assertThrows(() =>
    m.serializeConnectPacket(
      { properties: { maximum_packet_size: 0x1_0000_0000 } },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeConnAckPacket({ properties: { maximum_packet_size: 0 } }, w),
  );
  assertThrows(() =>
    m.serializeConnAckPacket(
      { properties: { maximum_packet_size: 0x1_0000_0000 } },
      w,
    ),
  );
});

test("Writer: finalizeMessageWithPayload checks remaining length and resets pos", () => {
  const w = new m.Writer();
  w.beginMessage();
  w.addUint8(1);
  // Reject remaining length exceeding 4-byte VBI limit without allocating 256MB.
  assertThrows(
    () =>
      w.finalizeMessageWithPayload(m.ControlPacketType.Publish, 0, {
        byteLength: 268_435_455,
      } as Uint8Array),
    m.PacketSizeExceededError,
  );

  w.beginMessage();
  w.addUint8(1);
  const out = w.finalizeMessageWithPayload(
    m.ControlPacketType.Publish,
    0,
    new Uint8Array(300),
  );
  assertEquals(out.length, 3 + 1 + 300);
  assertEquals(w.pos, m.maxFixedHeaderSize);
});

test("deserialize: AUTH rejects omitted property length and missing auth method", async () => {
  // Remaining Length = 0 is valid (Success, no properties).
  const r0 = new DataReader(Uint8Array.of(0xf0, 0x00));
  assertEquals(m.deserializePacket(mustReadFixedHeader(r0), r0), {
    type: m.ControlPacketType.Auth,
  });

  // Remaining Length = 1 (Reason Code without Property Length) is Malformed_Packet.
  try {
    await deserializeChunks(Uint8Array.of(0xf0, 0x01, 0x18));
    assert(false, "expected AUTH remaining length 1 to fail");
  } catch (err) {
    assert(err instanceof m.MqttProtocolError);
    assertEquals(err.reason, m.DisconnectReasonCode.Malformed_Packet);
  }

  // AUTH with Authentication Data (0x16) and no Authentication Method (0x15) is Protocol_Error.
  try {
    await deserializeChunks(
      Uint8Array.of(0xf0, 0x06, 0x18, 0x04, 0x16, 0x00, 0x01, 0xaa),
    );
    assert(false, "expected AUTH data without method to fail");
  } catch (err) {
    assert(err instanceof m.MqttProtocolError);
    assertEquals(err.reason, m.DisconnectReasonCode.Protocol_Error);
  }
});

test("serialize/deserialize: UTF-8 Will Payload allows U+0000 and rejects invalid UTF-8", () => {
  const w = new m.Writer();
  const packet: m.ConnectPacket = {
    type: m.ControlPacketType.Connect,
    client_id: m.asClientID("c1"),
    will: {
      topic: m.asTopic("will/nul"),
      payload: "hello\u0000world",
      properties: {
        payload_format_indicator: m.PayloadFormatIndicator.UTF8,
      },
    },
  };
  const buf = m.serializeConnectPacket(packet, w);
  const r = new DataReader(buf);
  const res = m.deserializePacket(mustReadFixedHeader(r), r) as m.ConnectPacket;
  assertEquals(res.will?.payload, "hello\u0000world");

  // Mutate payload bytes in wire packet to invalid UTF-8 (0xff 0xfe).
  const bad = buf.slice();
  const payloadOffset = bad.length - "hello\u0000world".length;
  bad[payloadOffset] = 0xff;
  bad[payloadOffset + 1] = 0xfe;
  const rBad = new DataReader(bad);
  const hBad = mustReadFixedHeader(rBad);
  assertThrows(() => m.deserializePacket(hBad, rBad));
});

test("DeserializeStream: distinguishes Protocol_Error, Topic_Alias_invalid, and Malformed_Packet", async () => {
  async function expectReason(
    bytes: Uint8Array,
    expected: m.DisconnectReasonCode,
  ) {
    try {
      await deserializeChunks(bytes);
      assert(false, `expected error with reason 0x${expected.toString(16)}`);
    } catch (err) {
      assert(err instanceof m.MqttProtocolError);
      assertEquals(err.reason, expected);
    }
  }

  // Topic Alias = 0 -> Topic_Alias_invalid (0x94)
  await expectReason(
    Uint8Array.of(0x30, 0x07, 0x00, 0x01, 0x61, 0x03, 0x23, 0x00, 0x00),
    m.DisconnectReasonCode.Topic_Alias_invalid,
  );

  // Packet ID = 0 -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x40, 0x02, 0x00, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // PUBLISH DUP=1 with QoS=0 -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x38, 0x04, 0x00, 0x01, 0x61, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Duplicate non-repeatable property -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(
      0x30,
      0x0c,
      0x00,
      0x01,
      0x61,
      0x08,
      0x03,
      0x00,
      0x01,
      0x62,
      0x03,
      0x00,
      0x01,
      0x62,
    ),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Duplicate Subscription Identifier in SUBSCRIBE -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(
      0x82,
      0x0b,
      0x00,
      0x01,
      0x04,
      0x0b,
      0x01,
      0x0b,
      0x02,
      0x00,
      0x01,
      0x61,
      0x00,
    ),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Receive Maximum = 0 -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x20, 0x06, 0x00, 0x00, 0x03, 0x21, 0x00, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Maximum Packet Size = 0 -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x20, 0x08, 0x00, 0x00, 0x05, 0x27, 0x00, 0x00, 0x00, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Subscription Identifier = 0 -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x30, 0x06, 0x00, 0x01, 0x61, 0x02, 0x0b, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Empty SUBSCRIBE payload -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x82, 0x03, 0x00, 0x01, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Empty UNSUBSCRIBE payload -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0xa2, 0x03, 0x00, 0x01, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // No Local = 1 on $share/ -> Protocol_Error (0x82)
  const shareFilter = new TextEncoder().encode("$share/g/a");
  await expectReason(
    Uint8Array.of(
      0x82,
      3 + 2 + shareFilter.length + 1,
      0x00,
      0x01,
      0x00,
      0x00,
      shareFilter.length,
      ...shareFilter,
      0x04,
    ),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // CONNACK Auth Data without Auth Method -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x20, 0x07, 0x00, 0x00, 0x04, 0x16, 0x00, 0x01, 0x01),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // CONNACK session_present=true with non-Success -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x20, 0x03, 0x01, 0x80, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // CONNACK maximum_QoS = 2 -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x20, 0x05, 0x00, 0x00, 0x02, 0x24, 0x02),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // PUBLISH empty topic without topic alias -> Protocol_Error (0x82)
  await expectReason(
    Uint8Array.of(0x30, 0x03, 0x00, 0x00, 0x00),
    m.DisconnectReasonCode.Protocol_Error,
  );

  // Wire-level syntax violation (reserved packet type 0) -> Malformed_Packet (0x81)
  await expectReason(
    Uint8Array.of(0x00, 0x00),
    m.DisconnectReasonCode.Malformed_Packet,
  );

  // Wire-level syntax violation (unknown property ID) -> Malformed_Packet (0x81)
  await expectReason(
    Uint8Array.of(0x30, 0x05, 0x00, 0x01, 0x61, 0x01, 0x2f),
    m.DisconnectReasonCode.Malformed_Packet,
  );
});

test("serializePubAck/PubRec/PubRel/PubComp omit reason code and properties when omitted or Success", () => {
  const w = new m.Writer();
  const pid = 42 as m.PacketIdentifier;

  assertEquals(
    m.serializePubAckPacket({ packet_identifier: pid }, w),
    Uint8Array.of(0x40, 0x02, 0x00, 42),
  );
  assertEquals(
    m.serializePubAckPacket(
      { packet_identifier: pid, reason_code: m.PubAckReasonCode.Success },
      w,
    ),
    Uint8Array.of(0x40, 0x02, 0x00, 42),
  );
  assertEquals(
    m.serializePubRecPacket({ packet_identifier: pid }, w),
    Uint8Array.of(0x50, 0x02, 0x00, 42),
  );
  assertEquals(
    m.serializePubRelPacket({ packet_identifier: pid }, w),
    Uint8Array.of(0x62, 0x02, 0x00, 42),
  );
  assertEquals(
    m.serializePubCompPacket({ packet_identifier: pid }, w),
    Uint8Array.of(0x70, 0x02, 0x00, 42),
  );

  // Non-success reason code emits reason code + property length 0.
  assertEquals(
    m.serializePubAckPacket(
      {
        packet_identifier: pid,
        reason_code: m.PubAckReasonCode.No_matching_subscribers,
      },
      w,
    ),
    Uint8Array.of(0x40, 0x04, 0x00, 42, 0x10, 0x00),
  );

  // Success with properties emits reason code 0 + properties.
  const withProps = m.serializePubAckPacket(
    { packet_identifier: pid, properties: { reason_string: "ok" } },
    w,
  );
  const r = new DataReader(withProps);
  assertEquals(m.deserializePacket(mustReadFixedHeader(r), r), {
    type: m.ControlPacketType.PubAck,
    packet_identifier: pid,
    reason_code: m.PubAckReasonCode.Success,
    properties: { reason_string: "ok" },
  });
});

test("serialize/deserialize: empty string properties preserved in CONNACK and DISCONNECT", () => {
  const w = new m.Writer();
  const connAck: m.ConnAckPacket = {
    type: m.ControlPacketType.ConnAck,
    session_present: false,
    connect_reason_code: m.ConnectReasonCode.Server_moved,
    properties: {
      assigned_client_id: "" as m.ClientID,
      response_information: "",
      server_reference: "",
    },
  };
  const caBuf = m.serializeConnAckPacket(connAck, w);
  const caR = new DataReader(caBuf);
  assertEquals(m.deserializePacket(mustReadFixedHeader(caR), caR), connAck);

  assertThrows(() =>
    m.serializeConnAckPacket(
      {
        connect_reason_code: m.ConnectReasonCode.Success,
        properties: { server_reference: "" },
      },
      w,
    ),
  );

  const disconnect: m.DisconnectPacket = {
    type: m.ControlPacketType.Disconnect,
    reason_code: m.DisconnectReasonCode.Use_another_server,
    properties: { server_reference: "" },
  };
  const dcBuf = m.serializeDisconnectPacket(disconnect, w);
  const dcR = new DataReader(dcBuf);
  assertEquals(m.deserializePacket(mustReadFixedHeader(dcR), dcR), disconnect);
});

test("serialize: validates flags, QoS, payload_format_indicator, reason codes, topics, and PingReq/PingResp", () => {
  const w = new m.Writer();
  const pid = 1 as m.PacketIdentifier;

  // Flags range 0..0xf
  for (const badFlags of [-1, 16, 1.5, Number.NaN]) {
    w.beginMessage();
    assertThrows(() =>
      w.finalizeMessage(m.ControlPacketType.PingReq, badFlags),
    );
    w.beginMessage();
    assertThrows(() =>
      w.finalizeMessageWithPayload(
        m.ControlPacketType.Publish,
        badFlags,
        new Uint8Array(1),
      ),
    );
  }

  // QoS range 0..2
  for (const badQos of [-1, 3, 4, 1.5]) {
    const qos = badQos as unknown as m.QoS;
    assertThrows(() =>
      m.serializeConnectPacket({ will: { topic: m.asTopic("a"), qos } }, w),
    );
    assertThrows(() =>
      m.serializePublishPacket(
        { topic: m.asTopic("a"), qos, packet_identifier: pid },
        w,
      ),
    );
    assertThrows(() =>
      m.serializeSubscribePacket(
        {
          packet_identifier: pid,
          subscriptions: [{ topic: m.asTopicFilter("a"), qos }],
        },
        w,
      ),
    );
  }

  // payload_format_indicator range 0..1
  for (const badPfi of [-1, 2, 1.5]) {
    const pfi = badPfi as unknown as m.PayloadFormatIndicator;
    assertThrows(() =>
      m.serializeConnectPacket(
        {
          will: {
            topic: m.asTopic("a"),
            properties: { payload_format_indicator: pfi },
          },
        },
        w,
      ),
    );
    assertThrows(() =>
      m.serializePublishPacket(
        {
          topic: m.asTopic("a"),
          properties: { payload_format_indicator: pfi },
        },
        w,
      ),
    );
  }

  // Invalid reason codes across all packet types
  assertThrows(() =>
    m.serializeConnAckPacket(
      { connect_reason_code: 0x05 as unknown as m.ConnectReasonCode },
      w,
    ),
  );
  assertThrows(() =>
    m.serializePubAckPacket(
      {
        packet_identifier: pid,
        reason_code: 0x05 as unknown as m.PubAckReasonCode,
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializePubRecPacket(
      {
        packet_identifier: pid,
        reason_code: 0x05 as unknown as m.PubRecReasonCode,
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializePubRelPacket(
      {
        packet_identifier: pid,
        reason_code: 0x05 as unknown as m.PubRelReasonCode,
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializePubCompPacket(
      {
        packet_identifier: pid,
        reason_code: 0x05 as unknown as m.PubCompReasonCode,
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeSubAckPacket(
      {
        packet_identifier: pid,
        reason_codes: [0x05 as unknown as m.SubAckReasonCode],
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeUnsubAckPacket(
      {
        packet_identifier: pid,
        reason_codes: [0x05 as unknown as m.UnsubAckReasonCode],
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeDisconnectPacket(
      { reason_code: 0x05 as unknown as m.DisconnectReasonCode },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeAuthPacket(
      { reason_code: 0x05 as unknown as m.AuthReasonCode },
      w,
    ),
  );

  // Topics & filters validated with asTopic / asTopicFilter
  assertThrows(() =>
    m.serializeConnectPacket({ will: { topic: "a/+" as m.Topic } }, w),
  );
  assertThrows(() =>
    m.serializeConnectPacket(
      {
        will: {
          topic: m.asTopic("a"),
          properties: { response_topic: "a/#" as m.Topic },
        },
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializePublishPacket(
      {
        topic: m.asTopic("a"),
        properties: { response_topic: "a/+" as m.Topic },
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeSubscribePacket(
      {
        packet_identifier: pid,
        subscriptions: [{ topic: "a/#/b" as m.TopicFilter }],
      },
      w,
    ),
  );
  assertThrows(() =>
    m.serializeUnsubscribePacket(
      {
        packet_identifier: pid,
        topic_filters: ["a/#/b" as m.TopicFilter],
      },
      w,
    ),
  );

  // serialize() PingReq / PingResp check maximumPacketSize and return fresh copies
  const pingReq = m.serialize({ type: m.ControlPacketType.PingReq }, w);
  assert(pingReq !== m.PingReqMessage);
  pingReq[0] = 0;
  assertEquals(m.PingReqMessage[0], 0xc0);

  const pingResp = m.serialize({ type: m.ControlPacketType.PingResp }, w);
  assert(pingResp !== m.PingRespMessage);
  pingResp[0] = 0;
  assertEquals(m.PingRespMessage[0], 0xd0);

  w.maximumPacketSize = 1;
  assertThrows(
    () => m.serialize({ type: m.ControlPacketType.PingReq }, w),
    m.PacketSizeExceededError,
  );
  assertThrows(
    () => m.serialize({ type: m.ControlPacketType.PingResp }, w),
    m.PacketSizeExceededError,
  );
});

test("TopicAliasMapper: validates maximum and maintains bijection on commitPublish", () => {
  const mapper = new m.TopicAliasMapper();
  for (const bad of [-1, 1.5, 65536, Number.NaN, Number.POSITIVE_INFINITY]) {
    assertThrows(() => {
      mapper.maximum = bad;
    }, RangeError);
  }
  mapper.maximum = 0;
  mapper.commitPublish("a", { topic_alias: 1 });
  assertEquals(mapper.previewPublish("a"), undefined);

  mapper.maximum = 2;
  mapper.commitPublish("", { topic_alias: 1 });
  assertThrows(() => {
    mapper.commitPublish("a", { topic_alias: 0 });
  }, RangeError);
  assertThrows(() => {
    mapper.commitPublish("a", { topic_alias: 3 });
  }, RangeError);

  // Remap "a" from alias 1 to alias 2 without leaving stale alias 1 -> "a".
  mapper.commitPublish("a", { topic_alias: 1 });
  mapper.commitPublish("a", { topic_alias: 2 });
  assertEquals(mapper.previewPublish("a"), { topic: "", topic_alias: 2 });
  // Next topic should claim freed alias 1 rather than overwriting alias 2.
  const bPreview = mapper.previewPublish("b");
  assertEquals(bPreview, { topic_alias: 1 });
  assert(bPreview);
  mapper.commitPublish("b", bPreview);
  assertEquals(mapper.previewPublish("a"), { topic: "", topic_alias: 2 });
  assertEquals(mapper.previewPublish("b"), { topic: "", topic_alias: 1 });
});

test("deserializeDisconnectPacket and deserializeAuthPacket enforce framing on multi-packet buffers", () => {
  const w = new m.Writer();
  const dc = m.serializeDisconnectPacket({}, w);
  const auth = m.serializeAuthPacket({}, w);
  const ping = m.PingReqMessage;

  const combined = new Uint8Array(dc.length + auth.length + ping.length);
  combined.set(dc, 0);
  combined.set(auth, dc.length);
  combined.set(ping, dc.length + auth.length);

  const r = new DataReader(combined);
  assertEquals(m.deserializeDisconnectPacket(mustReadFixedHeader(r), r), {
    type: m.ControlPacketType.Disconnect,
  });
  assertEquals(m.deserializeAuthPacket(mustReadFixedHeader(r), r), {
    type: m.ControlPacketType.Auth,
  });
  assertEquals(m.deserializePacket(mustReadFixedHeader(r), r), {
    type: m.ControlPacketType.PingReq,
  });
  assert(!r.hasMoreData);

  // Trailing byte inside DISCONNECT length is rejected.
  const badDc = new DataReader(Uint8Array.of(0xe0, 0x03, 0x00, 0x00, 0xff));
  assertThrows(() =>
    m.deserializeDisconnectPacket(mustReadFixedHeader(badDc), badDc),
  );

  // Trailing byte inside AUTH length is rejected.
  const badAuth = new DataReader(Uint8Array.of(0xf0, 0x03, 0x00, 0x00, 0xff));
  assertThrows(() =>
    m.deserializeAuthPacket(mustReadFixedHeader(badAuth), badAuth),
  );
});

test("PayloadFormatIndicator is a runtime enum", () => {
  assertEquals(typeof m.PayloadFormatIndicator, "object");
  assertEquals(m.PayloadFormatIndicator.Binary, 0);
  assertEquals(m.PayloadFormatIndicator.UTF8, 1);
});

test("assertValidMqttString validates UTF-8 byte length and surrogates", () => {
  // Valid 2-byte, 3-byte, and 4-byte (surrogate pair) characters within 65535 bytes
  m.assertValidMqttString("string", "é".repeat(32_767)); // 65534 UTF-8 bytes
  m.assertValidMqttString("string", "€".repeat(21_845)); // 65535 UTF-8 bytes
  m.assertValidMqttString("string", "😀".repeat(16_383)); // 65532 UTF-8 bytes

  // Exceeding 65535 UTF-8 bytes with <= 65535 UTF-16 code units
  assertThrows(
    () => {
      m.assertValidMqttString("string", "é".repeat(32_768));
    },
    Error,
    "65535",
  );
  assertThrows(
    () => {
      m.assertValidMqttString("string", "€".repeat(21_846));
    },
    Error,
    "65535",
  );
  assertThrows(
    () => {
      m.assertValidMqttString("string", "😀".repeat(16_384));
    },
    Error,
    "65535",
  );

  // Unpaired high and low surrogates
  assertThrows(
    () => {
      m.assertValidMqttString("string", "\ud800");
    },
    Error,
    "unpaired surrogate",
  );
  assertThrows(
    () => {
      m.assertValidMqttString("string", "\udfff");
    },
    Error,
    "unpaired surrogate",
  );
  assertThrows(
    () => {
      m.assertValidMqttString("string", "a\ud800b");
    },
    Error,
    "unpaired surrogate",
  );
});

test("UTF-8 codec: ASCII, boundary lengths, non-ASCII, NUL, and invalid UTF-8", () => {
  const w = new m.Writer();

  // Exercise short, medium (7, 8, 9, 16, 63, 64, 65, 128), and non-ASCII strings.
  const topics = [
    "a",
    "1234567",
    "12345678",
    "123456789",
    "home/kitchen/temperature",
    "a".repeat(63),
    "b".repeat(64),
    "c".repeat(65),
    "d".repeat(128),
    "büro/küche/wärme",
    "a".repeat(10) + "/日本語/🌡️",
    "€".repeat(40),
  ];

  const payloads = [
    "",
    '{"temp":22.4}',
    "x".repeat(64),
    "y".repeat(2000),
    "Messwert: 22,4 °C 🌡️",
    "äöüß".repeat(400),
  ];

  for (const topic of topics) {
    for (const payload of payloads) {
      const pkt: m.PublishPacket = {
        type: m.ControlPacketType.Publish,
        topic: m.asTopic(topic),
        payload,
        properties: {
          payload_format_indicator: m.PayloadFormatIndicator.UTF8,
          content_type: "text/plain",
          user_properties: [
            { key: "k1", value: "v1" },
            { key: "schlüssel", value: "wert-🌡️" },
            { key: "k".repeat(64), value: "v".repeat(65) },
          ],
        },
      };
      const bytes = m.serializePublishPacket(pkt, w);
      const r = new DataReader(bytes);
      const h = mustReadFixedHeader(r);
      const decoded = m.deserializePacket(h, r) as m.PublishPacket;
      assertEquals(decoded.topic, topic);
      assertEquals(decoded.payload ?? "", payload);
      assertEquals(decoded.properties?.content_type, "text/plain");
      assertEquals(
        decoded.properties?.user_properties,
        pkt.properties?.user_properties,
      );
    }
  }

  // Serialize rejects NUL bytes and unpaired surrogates in ASCII and non-ASCII strings.
  for (const bad of [
    "\u0000",
    "abc\u0000def",
    "a".repeat(7) + "\u0000",
    "a".repeat(8) + "\u0000",
    "a".repeat(64) + "\u0000",
    "ä\u0000b",
  ]) {
    assertThrows(
      () => {
        w.addUTF8String(bad);
      },
      Error,
      "null character",
    );
  }
  assertThrows(
    () => {
      w.addUTF8String("a\ud800b");
    },
    Error,
    "unpaired surrogate",
  );
  assertThrows(
    () => {
      w.addUTF8String("ä\udfff");
    },
    Error,
    "unpaired surrogate",
  );

  // Deserialize rejects NUL bytes at various offsets (short, after non-ASCII, and > 64 bytes).
  const nulStrings: Uint8Array[] = [
    Uint8Array.of(0x00),
    Uint8Array.of(0x61, 0x00, 0x62),
    Uint8Array.of(0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x00),
    Uint8Array.of(0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x00),
    Uint8Array.of(0xc3, 0xa4, 0x00, 0x62), // "ä\0b"
    Uint8Array.of(
      0x61,
      0x61,
      0x61,
      0x61,
      0x61,
      0x61,
      0x61,
      0x61,
      0xc3,
      0xa4,
      0x00,
    ),
    (() => {
      const long = new Uint8Array(70).fill(0x61);
      long[68] = 0x00;
      return long;
    })(),
  ];
  for (const rawTopic of nulStrings) {
    // PUBLISH QoS 0: [0x30, remainingLen, topicLenHi, topicLenLo, ...rawTopic, 0x00 (propsLen)]
    const remaining = 2 + rawTopic.length + 1;
    const buf = new Uint8Array(2 + remaining);
    buf[0] = 0x30;
    buf[1] = remaining;
    buf[2] = rawTopic.length >> 8;
    buf[3] = rawTopic.length & 0xff;
    buf.set(rawTopic, 4);
    buf[4 + rawTopic.length] = 0x00;
    const r = new DataReader(buf);
    const h = mustReadFixedHeader(r);
    assertThrows(() => m.deserializePacket(h, r), Error, "U+0000");
  }

  // Deserialize rejects invalid UTF-8 byte sequences (fatal TextDecoder).
  const badUtf8Strings: Uint8Array[] = [
    Uint8Array.of(0xff, 0xfe),
    Uint8Array.of(0x61, 0x62, 0x63, 0x80),
    Uint8Array.of(0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0xc3, 0x28),
    (() => {
      const long = new Uint8Array(70).fill(0x61);
      long[69] = 0xff;
      return long;
    })(),
  ];
  for (const rawTopic of badUtf8Strings) {
    const remaining = 2 + rawTopic.length + 1;
    const buf = new Uint8Array(2 + remaining);
    buf[0] = 0x30;
    buf[1] = remaining;
    buf[2] = rawTopic.length >> 8;
    buf[3] = rawTopic.length & 0xff;
    buf.set(rawTopic, 4);
    buf[4 + rawTopic.length] = 0x00;
    const r = new DataReader(buf);
    const h = mustReadFixedHeader(r);
    assertThrows(() => m.deserializePacket(h, r), TypeError);
  }

  // Fixed-size buffer (automaticallyExtendBuffer: false) fits exact UTF-8 byte lengths and throws RangeError on overflow.
  const exactUtf8 = new m.Writer({
    bufferSize: m.maxFixedHeaderSize + 2 + 5,
    automaticallyExtendBuffer: false,
  });
  exactUtf8.addUTF8String("hello");
  assertEquals(exactUtf8.pos, m.maxFixedHeaderSize + 7);
  assertThrows(() => {
    const tight = new m.Writer({
      bufferSize: m.maxFixedHeaderSize + 2 + 4,
      automaticallyExtendBuffer: false,
    });
    tight.addUTF8String("hello");
  }, RangeError);
  const exactRaw = new m.Writer({
    bufferSize: m.maxFixedHeaderSize + 5,
    automaticallyExtendBuffer: false,
  });
  assertEquals(exactRaw.addString("hello"), 5);
  assertThrows(() => {
    const tight = new m.Writer({
      bufferSize: m.maxFixedHeaderSize + 4,
      automaticallyExtendBuffer: false,
    });
    tight.addString("hello");
  }, RangeError);

  // SharedArrayBuffer-backed DataReader decodes UTF-8 strings safely.
  const sabPkt = m.serializePublishPacket(
    { topic: m.asTopic("sab/topic/ä"), payload: "hello-sab" },
    w,
  );
  const sab = new SharedArrayBuffer(sabPkt.byteLength);
  new Uint8Array(sab).set(sabPkt);
  const sabReader = new DataReader(sab);
  const sabHeader = mustReadFixedHeader(sabReader);
  const sabDecoded = m.deserializePacket(
    sabHeader,
    sabReader,
  ) as m.PublishPacket;
  assertEquals(sabDecoded.topic, "sab/topic/ä");
  assertEquals(sabDecoded.payload, "hello-sab");
});

test("serializePublishPacketView matches serializePublishPacket and returns a view for small packets", () => {
  const w = new m.Writer();
  const smallPacket: m.PublishPacket = {
    type: m.ControlPacketType.Publish,
    topic: m.asTopic("sensors/room1/temp"),
    payload: '{"temp":21.5}',
    properties: {
      user_properties: [{ key: "unit", value: "C" }],
    },
  };

  const owned = m.serializePublishPacket(smallPacket, w);
  const view = m.serializePublishPacketView(smallPacket, w);
  assertEquals(view, owned);

  // Overwriting the writer mutates `view` (it aliases the writer's buffer)
  // while leaving `owned` untouched.
  const viewSnapshot = view.slice();
  const second = m.serializePublishPacketView(
    {
      topic: m.asTopic("other/topic/name/here"),
      payload: "zzzzzzzzzzzzzzzzzzzz",
    },
    w,
  );
  assert(second.byteLength > 0);
  assertEquals(owned, viewSnapshot);
  assert(
    view.some((byte, idx) => byte !== viewSnapshot[idx]),
    "expected view to share the writer buffer",
  );

  // Also test topic/alias overrides and large payload (> 1024 chars / > 256 bytes).
  const aliasedOwned = m.serializePublishPacket(
    { topic: m.asTopic("sensors/room1/temp"), payload: new Uint8Array([1, 2]) },
    w,
    { topic: "", topic_alias: 3 },
  );
  const aliasedView = m.serializePublishPacketView(
    { topic: m.asTopic("sensors/room1/temp"), payload: new Uint8Array([1, 2]) },
    w,
    { topic: "", topic_alias: 3 },
  );
  assertEquals(aliasedView, aliasedOwned);

  const largeBinary = new Uint8Array(512).fill(0x5a);
  const largeOwned = m.serializePublishPacket(
    { topic: m.asTopic("sensors/big"), payload: largeBinary },
    w,
  );
  const largeView = m.serializePublishPacketView(
    { topic: m.asTopic("sensors/big"), payload: largeBinary },
    w,
  );
  assertEquals(largeView, largeOwned);

  const largeString = "hello-world-".repeat(200);
  const largeStrOwned = m.serializePublishPacket(
    { topic: m.asTopic("sensors/big-str"), payload: largeString },
    w,
  );
  const largeStrView = m.serializePublishPacketView(
    { topic: m.asTopic("sensors/big-str"), payload: largeString },
    w,
  );
  assertEquals(largeStrView, largeStrOwned);
});

test("DeserializeStream: split fixed headers and large (> 256 KiB) multi-chunk reassembly", async () => {
  const w = new m.Writer();

  // 1. Medium packet (10 KiB) with fixed header split across chunks (1 + 1 + 1 + body chunks).
  const medPayload = new Uint8Array(10 * 1024);
  for (let i = 0; i < medPayload.length; i++) medPayload[i] = i & 0xff;
  const medPacket = m.serializePublishPacket(
    { topic: m.asTopic("stream/medium"), payload: medPayload },
    w,
  );
  const medResult = await deserializeChunks(
    medPacket.subarray(0, 1),
    new Uint8Array(0),
    medPacket.subarray(1, 2),
    medPacket.subarray(2, 500),
    medPacket.subarray(500, 5000),
    medPacket.subarray(5000),
  );
  assertEquals(medResult.length, 1);
  const medDecoded = medResult[0] as m.PublishPacket;
  assertEquals(medDecoded.topic, "stream/medium");
  assert(medDecoded.payload instanceof DataReader);
  assertEquals(medDecoded.payload.asUint8Array(), medPayload);

  // 2. Large packet (> 256 KiB) split across many chunks with a trailing PINGREQ in the last chunk.
  const largeSize = 300 * 1024;
  const largePayload = new Uint8Array(largeSize);
  for (let i = 0; i < largeSize; i++) largePayload[i] = (i * 31) & 0xff;
  const largePacket = m.serializePublishPacket(
    { topic: m.asTopic("stream/large"), payload: largePayload },
    w,
  );
  assert(largePacket.byteLength > 256 * 1024);

  // Case 2a: intact fixed header in first chunk, followed by 64 KiB chunks + trailing PINGREQ.
  const chunks2a: Uint8Array[] = [];
  for (let offset = 0; offset < largePacket.length; offset += 64 * 1024) {
    const end = Math.min(offset + 64 * 1024, largePacket.length);
    if (end === largePacket.length) {
      const tail = new Uint8Array(end - offset + m.PingReqMessage.length);
      tail.set(largePacket.subarray(offset, end), 0);
      tail.set(m.PingReqMessage, end - offset);
      chunks2a.push(tail);
    } else {
      chunks2a.push(largePacket.subarray(offset, end));
      if (offset === 0) chunks2a.push(new Uint8Array(0));
    }
  }
  const res2a = await deserializeChunks(...chunks2a);
  assertEquals(res2a.length, 2);
  const decoded2a = res2a[0] as m.PublishPacket;
  assertEquals(decoded2a.topic, "stream/large");
  assert(decoded2a.payload instanceof DataReader);
  assertEquals(decoded2a.payload.asUint8Array(), largePayload);
  assertEquals(res2a[1], { type: m.ControlPacketType.PingReq });

  // Case 2b: split 4-byte fixed header (2 bytes + rest of header & body chunks) for > 256 KiB packet.
  const res2b = await deserializeChunks(
    largePacket.subarray(0, 2),
    largePacket.subarray(2, 100_000),
    largePacket.subarray(100_000, 220_000),
    largePacket.subarray(220_000),
  );
  assertEquals(res2b.length, 1);
  const decoded2b = res2b[0] as m.PublishPacket;
  assertEquals(decoded2b.topic, "stream/large");
  assert(decoded2b.payload instanceof DataReader);
  assertEquals(decoded2b.payload.asUint8Array(), largePayload);

  // Case 2c: large packet exceeding maximumPacketSize is rejected with Packet_too_large.
  const tooLargeSource = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(largePacket.subarray(0, 16));
      controller.close();
    },
  });
  await assertRejects(
    () =>
      Array.fromAsync(
        tooLargeSource.pipeThrough(
          new TransformStream(
            new m.DeserializeStream({ maximumPacketSize: 280 * 1024 }),
          ),
        ),
      ),
    m.MqttProtocolError,
    "too large",
  );

  // Case 2d: truncated large (> 256 KiB) packet errors on flush.
  const truncatedLargeSource = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(largePacket.subarray(0, 1000));
      controller.enqueue(largePacket.subarray(1000, 2000));
      controller.close();
    },
  });
  await assertRejects(
    () =>
      Array.fromAsync(
        truncatedLargeSource.pipeThrough(
          new TransformStream(new m.DeserializeStream()),
        ),
      ),
    m.MqttProtocolError,
    "Incomplete MQTT packet",
  );
});

test("asTopicFilter: wildcard and shared subscription edge cases", () => {
  // Valid edge cases
  for (const valid of [
    "#",
    "+",
    "/#",
    "/+",
    "+/",
    "+/+",
    "+/#",
    "//+/#",
    "$share/g/#",
    "$share/g/+",
    "$share/g/a/+/b/#",
    "$share/group-1/+/+",
  ]) {
    assertEquals(m.asTopicFilter(valid), valid);
  }

  // Invalid edge cases
  for (const invalid of [
    "#/",
    "#/+",
    "##",
    "++",
    "+#",
    "#+",
    "a/#/",
    "a/+/b#/",
    "a/b+/c",
    "$share/",
    "$share/g",
    "$share//a",
    "$share/g/",
    "$share/g+/a",
    "$share/g#/a",
    "$share/g/$share/h/a",
    "$share/g/a/#/b",
    "$share/g/a/b+",
  ]) {
    assertThrows(() => m.asTopicFilter(invalid));
  }
});

test("deserializePacket: enforces packet and property bounds without sub-DataReader overrun", () => {
  const w = new m.Writer();
  const validPub = m.serializePublishPacket(
    {
      topic: m.asTopic("sensors/offset-test"),
      payload: "ok",
      properties: { content_type: "text/plain" },
    },
    w,
  );

  // Verify decoding from a DataReader with a non-zero byteOffset.
  const padded = new Uint8Array(10 + validPub.length + 5);
  padded.set(validPub, 10);
  const offsetReader = new DataReader(padded, 10, validPub.length);
  const h = mustReadFixedHeader(offsetReader);
  const decoded = m.deserializePacket(h, offsetReader) as m.PublishPacket;
  assertEquals(decoded.topic, "sensors/offset-test");
  assertEquals(decoded.payload, "ok");
  assertEquals(decoded.properties?.content_type, "text/plain");
  assert(!offsetReader.hasMoreData);

  // Truncated topic length inside a multi-packet buffer must throw instead of reading packet 2.
  // Packet 1: PUBLISH remaining=4, topic length=10, only 2 bytes inside frame; followed by PINGREQ.
  const truncatedTopic = new Uint8Array([
    0x30, 0x04, 0x00, 0x0a, 0x61, 0x62, 0xc0, 0x00, 0xc0, 0x00, 0xc0, 0x00,
    0xc0, 0x00,
  ]);
  const r1 = new DataReader(truncatedTopic);
  const h1 = mustReadFixedHeader(r1);
  assertThrows(() => m.deserializePacket(h1, r1));

  // Truncated property string inside a packet with payload must throw instead of reading payload.
  // PUBLISH remaining=9: topic "a" (3B), propsLen=2, prop Content_Type (0x03) + 1 byte only, then 3B payload.
  const truncatedProp = new Uint8Array([
    0x30, 0x09, 0x00, 0x01, 0x61, 0x02, 0x03, 0x00, 0x01, 0x62, 0x63,
  ]);
  const r2 = new DataReader(truncatedProp);
  const h2 = mustReadFixedHeader(r2);
  assertThrows(() => m.deserializePacket(h2, r2));
});
