/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import { test, vi } from "vitest";
import { assert, assertEquals, assertThrows } from "../test_util.ts";
import { deserialize, serialize, Serializer } from "./mod.ts";
import {
  DataReader,
  DataWriter,
  IncompleteDataError,
  toHexString,
} from "../helper/mod.ts";

test("serializeTest", () => {
  const s = new Serializer();

  const doit = (
    input: unknown,
    expected?: string,
    expectedOutput?: unknown,
  ) => {
    s.reset();
    s.add(input);
    const r = s.getBufferView();
    if (expected !== undefined) {
      assertEquals(toHexString(r), expected);
    }
    assertEquals(deserialize(r), expectedOutput ?? input);
  };

  doit({}, "80");
  assertThrows(() => deserialize(new Uint8Array()), IncompleteDataError);

  doit(true, "c3");
  doit(false, "c2");
  doit({ 0: null }, "81a130c0", { 0: undefined });
  doit(42, "2a", 42);
  doit(42n, "2a", 42);
  doit(34244n, "cd85c4", 34244);
  doit(2 ** 15 - 1, "cd7fff");
  doit(2 ** 30 - 1, "ce3fffffff");
  doit(2 ** 45 - 1, "cf00001fffffffffff");
  doit(2 ** 53 - 1, "cf001fffffffffffff");
  doit(2n ** 53n - 1n, "cf001fffffffffffff", 2 ** 53 - 1);
  doit(2n ** 54n - 1n, "cf003fffffffffffff");
  doit(2n ** 62n - 1n, "cf3fffffffffffffff");
  doit(-12, "f4", -12);
  doit(-12n, "f4", -12);
  doit(-34244n, "d2ffff7a3c", -34244);
  doit(-(2 ** 15 - 1), "d18001");
  doit(-(2 ** 30 - 1), "d2c0000001");
  doit(-(2 ** 45 - 1), "d3ffffe00000000001");
  doit(-(2 ** 53 - 1), "d3ffe0000000000001");
  doit(-(2n ** 53n - 1n), "d3ffe0000000000001", -(2 ** 53 - 1));
  doit(-(2n ** 56n - 3n), "d3ff00000000000003");
  doit(-(2n ** 62n - 3n), "d3c000000000000003");
  doit(
    "test string with äüößêú ù KKS§$%&/(89898908902839489028349890yxcvbndfhg\"'",
    "d9517465737420737472696e67207769746820c3a4c3bcc3b6c39fc3aac3ba20c3b9204b4b53c2a72425262f28383938393839303839303238333934383930323833343938393079786376626e646668672227",
  );
  doit(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, "hallo"],
    "9f0102030405060708090a0b0c0d0ea568616c6c6f",
  );
  doit(
    [
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      9,
      10,
      11,
      12,
      13,
      14,
      15,
      "hallo",
      "welt?",
      [1, 2, 3, 4, 5, [1, 2, 3, 4, 5, [1, 2, 3, 4, 5, 6, [1, 2, 3, 4, 5, 6]]]],
    ],
    "dc00120102030405060708090a0b0c0d0e0fa568616c6c6fa577656c743f9601020304059601020304059701020304050696010203040506",
  );
  doit({ foo: "bar" }, "81a3666f6fa3626172");
  doit(new Date());

  doit(
    {
      fisch: "hallo",
      oh: 42,
      bla: [1, 2, 3, 4, 5, 6],
      "44": { "1": 2, "3": 4 },
      "99": 12.44,
      jein: 9383387773773,
    },
    "86a2343482a13102a13304a23939cb4028e147ae147ae1a56669736368a568616c6c6fa26f682aa3626c6196010203040506a46a65696ecf00000888bd7ebb4d",
  );

  doit(
    {
      fisch: "hallo",
      oh: 42,
      bla: [
        1,
        2,
        3,
        4,
        5,
        6,
        7,
        8,
        9,
        10,
        "hallo",
        99,
        "Übung",
        2n ** 62n - 1n,
        2n ** 55n - 7n,
        [1, [2, 3, 4, 5, 6, 7, 8, 9, 10], 3, 4, 5, 6, 7, 8, 9, 10],
        "hallo",
        undefined,
        "???",
        42,
      ],
      44: { 1: 2, 3: 4 },
      99: 12.44,
      jein: 938338777332233773n,
      wie: undefined,
      wie2: undefined,
    },
    "88a2343482a13102a13304a23939cb4028e147ae147ae1a56669736368a568616c6c6fa26f682aa3626c61dc00140102030405060708090aa568616c6c6f63a6c39c62756e67cf3fffffffffffffffcf007ffffffffffff99a019902030405060708090a030405060708090aa568616c6c6fc0a33f3f3f2aa46a65696ecf0d05a6257ddcb62da3776965c0a477696532c0",
  );

  doit(
    {
      0: 1704873107862761,
      1: 7,
    },
    "82a130cf00060e92b3fb34e9a13107",
  );

  doit(
    {
      0: 1234567890,
      1: {
        0: {
          0: {
            9: "hihihihihihihihihihihihihihihihihihihi",
            10: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 0]),
          },
          bla: "123456789012345678901234567890",
        },
        nein: "123456789012345678901234567890",
      },
      äß: new Uint8Array([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0,
      ]),
      something: "123456789012345678901234567890",
    },
    "84a130ce499602d2a13182a13082a13082a139d9266869686968696869686968696869686968696869686968696869686968696869686968696869a23130c40a01020304050607080900a3626c61be313233343536373839303132333435363738393031323334353637383930a46e65696ebe313233343536373839303132333435363738393031323334353637383930a4c3a4c39fc4140102030405060708090001020304050607080900a9736f6d657468696e67be313233343536373839303132333435363738393031323334353637383930",
  );
});

test("msgpack: typed arrays, Set, Map and DataView roundtrip", () => {
  const cases: [unknown, unknown][] = [
    [new Int8Array([1, -2, -128, 127]), [1, -2, -128, 127]],
    [new Uint8ClampedArray([0, 128, 255]), [0, 128, 255]],
    [new Uint8Array([1, 2, 255]), new Uint8Array([1, 2, 255])],
    [new Int16Array([1, -2, 3]), [1, -2, 3]],
    [new Uint16Array([1, 2, 3]), [1, 2, 3]],
    [new Int32Array([1, -2, 3]), [1, -2, 3]],
    [new Uint32Array([1, 2, 3]), [1, 2, 3]],
    [new Float32Array([1.5, -2.5]), [1.5, -2.5]],
    [new Float64Array([1.5, -2.5]), [1.5, -2.5]],
    [new BigInt64Array([1n, -2n]), [1, -2]],
    [new BigUint64Array([1n, 2n]), [1, 2]],
    [new Set([1, "a"]), [1, "a"]],
    [
      new Map([
        ["k", 1],
        ["x", 2],
      ]),
      { k: 1, x: 2 },
    ],
    [new DataView(new Uint8Array([1, 2, 3]).buffer), new Uint8Array([1, 2, 3])],
  ];
  for (const [input, expected] of cases) {
    assertEquals(deserialize(serialize(input)), expected);
  }
});

test("msgpack: serializeNumbersAsFloats uses float32", () => {
  const s = new Serializer();
  s.add(1.5, {
    transferTypedArraysAsBinary: false,
    serializeNumbersAsFloats: true,
  });
  assertEquals(toHexString(s.getBufferView()), "ca3fc00000");
  assertEquals(deserialize(s.getBufferView()), 1.5);
  s.reset();
  s.add(1.5);
  assertEquals(toHexString(s.getBufferView()), "cb3ff8000000000000");
  assertEquals(deserialize(s.getBufferView()), 1.5);

  // Non-safe integers keep float64 precision even when serializeNumbersAsFloats is true
  const nonSafeInt = 2 ** 53 + 2;
  const encodedNonSafe = serialize(nonSafeInt, {
    serializeNumbersAsFloats: true,
  });
  assertEquals(encodedNonSafe[0], 0xcb);
  assertEquals(deserialize(encodedNonSafe), nonSafeInt);
});

test("msgpack: symbol and function throw", () => {
  assertThrows(() => serialize(Symbol("x")));
  assertThrows(() => serialize(() => undefined));
});

test("msgpack: addExt rejects out-of-range type", () => {
  const s = new Serializer();
  assertThrows(() => {
    s.addExt(128, new Uint8Array([1]));
  });
  assertThrows(() => {
    s.addExt(-129, new Uint8Array([1]));
  });
});

test("msgpack: extension types roundtrip via handler", () => {
  const handler = (_type: number, data: DataReader) =>
    data.getUint8Array(data.remainingSize);

  // ext_8 (non-fixext length)
  let s = new Serializer();
  s.addExt(5, new Uint8Array([1, 2, 3]));
  assertEquals(
    deserialize(s.getBufferView(), handler),
    new Uint8Array([1, 2, 3]),
  );

  // fixext sizes 1/2/4/8/16
  for (const len of [1, 2, 4, 8, 16]) {
    s = new Serializer();
    const data = new Uint8Array(len).fill(0x7e);
    s.addExt(7, data);
    assertEquals(deserialize(s.getBufferView(), handler), data);
  }
});

test("msgpack: unknown extension without handler throws", () => {
  const s = new Serializer();
  s.addExt(42, new Uint8Array([1]));
  assertThrows(() => deserialize(s.getBufferView()));
});

test("msgpack: Date timestamp 32 and 96 roundtrip", () => {
  // timestamp 32: whole seconds within 32-bit range
  const d32 = new Date(12345 * 1000);
  assertEquals(deserialize(serialize(d32)), d32);

  // timestamp 96: dates before the epoch (negative seconds) and extreme Date boundaries
  for (const ms of [
    -12345 * 1000,
    -1,
    -8_639_999_999_999_999,
    -8_640_000_000_000_000,
    8_639_999_999_999_999,
    8_640_000_000_000_000,
  ]) {
    const d96 = new Date(ms);
    assertEquals(deserialize(serialize(d96)), d96);
  }
});

test("msgpack: str_16 and bin_16 boundaries", () => {
  const str256 = "a".repeat(256);
  assertEquals(deserialize(serialize(str256)), str256);

  const bin256 = new Uint8Array(256).fill(0xab);
  assertEquals(deserialize(serialize(bin256)), bin256);
});

test("msgpack: map_16 and array_16 headers", () => {
  const obj: Record<string, number> = {};
  for (let i = 0; i < 16; i++) obj[`k${i}`] = i;
  assertEquals(deserialize(serialize(obj)), obj);

  const arr = Array.from({ length: 16 }, (_, i) => i);
  assertEquals(deserialize(serialize(arr)), arr);
});

test("msgpack: mapMode controls map deserialization", () => {
  const numericMapBytes = serialize(
    new Map<number, string>([
      [0, "zero"],
      [1, "one"],
      [-5, "neg"],
    ]),
  );
  const mixedKeyBytes = serialize(
    new Map<number | string, string>([
      [0, "zero"],
      ["name", "test"],
    ]),
  );
  const nonPrimitiveKeyBytes = serialize(
    new Map<number | string | undefined, string>([
      [1, "number"],
      ["1", "string"],
      [undefined, "nil"],
    ]),
  );
  const stringMapBytes = serialize({ a: 1, nested: { b: 2 } });

  // Default ("object"): string and number keys decode to plain objects
  const numericDecoded = deserialize(numericMapBytes);
  assert(!(numericDecoded instanceof Map));
  assertEquals(numericDecoded, { 0: "zero", 1: "one", "-5": "neg" });

  const mixedDecoded = deserialize(mixedKeyBytes);
  assert(!(mixedDecoded instanceof Map));
  assertEquals(mixedDecoded, { 0: "zero", name: "test" });

  // Default ("object"): other key types throw instead of returning a Map
  assertThrows(
    () => deserialize(nonPrimitiveKeyBytes),
    Error,
    "map key must be string or number, got undefined",
  );
  assertThrows(
    () => deserialize(serialize(new Map([[true, 1]]))),
    Error,
    "map key must be string or number, got boolean",
  );
  assertThrows(
    () => deserialize(serialize(new Map([[2n ** 62n, 1]]))),
    Error,
    "map key must be string or number, got bigint",
  );

  // "auto": string and number keys decode to plain objects, other keys fall back to Map
  const autoNumeric = deserialize(numericMapBytes, undefined, {
    mapMode: "auto",
  });
  assert(!(autoNumeric instanceof Map));
  assertEquals(autoNumeric, { 0: "zero", 1: "one", "-5": "neg" });

  const autoFallback = deserialize(nonPrimitiveKeyBytes, undefined, {
    mapMode: "auto",
  });
  assert(autoFallback instanceof Map);
  assertEquals(
    autoFallback,
    new Map<number | string | undefined, string>([
      [1, "number"],
      ["1", "string"],
      [undefined, "nil"],
    ]),
  );

  // "map": all maps (including empty, string-keyed, and nested) decode to Map
  const emptyMap = deserialize(serialize({}), undefined, { mapMode: "map" });
  assert(emptyMap instanceof Map);
  assertEquals(emptyMap.size, 0);

  const forcedStringMap = deserialize(stringMapBytes, undefined, {
    mapMode: "map",
  });
  assert(forcedStringMap instanceof Map);
  assertEquals(
    forcedStringMap,
    new Map<unknown, unknown>([
      ["a", 1],
      ["nested", new Map([["b", 2]])],
    ]),
  );

  const forcedNumStrMap = deserialize(
    serialize(
      new Map<number | string, string>([
        [1, "number"],
        ["1", "string"],
      ]),
    ),
    undefined,
    { mapMode: "map" },
  );
  assert(forcedNumStrMap instanceof Map);
  assertEquals(forcedNumStrMap.get(1), "number");
  assertEquals(forcedNumStrMap.get("1"), "string");
});

test("msgpack: never_used (0xc1) is rejected", () => {
  assertThrows(
    () => deserialize(Uint8Array.of(0xc1)),
    Error,
    "Invalid MessagePack format",
  );
});

test("msgpack: __proto__ map key does not pollute the prototype", () => {
  // fixmap(1) { "__proto__": { "polluted": true } }
  const data = new Uint8Array([
    0x81,
    0xa9,
    0x5f,
    0x5f,
    0x70,
    0x72,
    0x6f,
    0x74,
    0x6f,
    0x5f,
    0x5f, // "__proto__"
    0x81,
    0xa8,
    0x70,
    0x6f,
    0x6c,
    0x6c,
    0x75,
    0x74,
    0x65,
    0x64, // "polluted"
    0xc3, // true
  ]);
  const result = deserialize(data) as Record<string, unknown>;
  assert(
    Object.prototype.hasOwnProperty.call(result, "__proto__"),
    "the __proto__ key must be an own property",
  );
  assertEquals(
    ({} as Record<string, unknown>).polluted,
    undefined,
    "Object.prototype must not be polluted",
  );
});

test("msgpack: deserialize enforces big-endian on little-endian DataReader", () => {
  const encoded = serialize({
    u16: 300,
    u32: 0x12345678,
    i64: -(2 ** 40),
    u64Big: 2n ** 62n + 5n,
    f64: 1.5,
    str: "hello world",
    bin: new Uint8Array([1, 2, 3, 4]),
    date: new Date(1_700_000_000_123),
  });
  const reader = new DataReader(encoded, 0, encoded.byteLength, true);
  assertEquals(reader.littleEndian, true);
  const decoded = deserialize(reader);
  assertEquals(reader.littleEndian, true);
  assertEquals(decoded, {
    u16: 300,
    u32: 0x12345678,
    i64: -(2 ** 40),
    u64Big: 2n ** 62n + 5n,
    f64: 1.5,
    str: "hello world",
    bin: new Uint8Array([1, 2, 3, 4]),
    date: new Date(1_700_000_000_123),
  });

  // Also restores littleEndian when deserialization throws
  const badReader = new DataReader(Uint8Array.of(0xc1), 0, 1, true);
  assertThrows(() => deserialize(badReader));
  assertEquals(badReader.littleEndian, true);
  assertEquals(badReader.pos, 0);
});

test("msgpack: float encoding encodes safe integers (including -0) as ints and round-trips special floats", () => {
  // -0 is a safe integer in JS and encodes as 1-byte integer 0 (matching 1.5/1.6 and JSON)
  assertEquals(toHexString(serialize(-0)), "00");
  assertEquals(deserialize(serialize(-0)), 0);
  assertEquals(
    toHexString(serialize(-0, { serializeNumbersAsFloats: true })),
    "00",
  );

  // addFloat32/addFloat64 encode safe integers as MessagePack integers, and fractional floats as float32/float64
  const s = new Serializer();
  const floatCases: ["addFloat32" | "addFloat64", number, string, number][] = [
    ["addFloat32", 42, "2a", 42],
    ["addFloat32", 0, "00", 0],
    ["addFloat32", -0, "00", 0],
    ["addFloat32", -12, "f4", -12],
    ["addFloat32", 1.5, "ca3fc00000", 1.5],
    ["addFloat64", 42, "2a", 42],
    ["addFloat64", 0, "00", 0],
    ["addFloat64", -0, "00", 0],
    ["addFloat64", -12, "f4", -12],
    ["addFloat64", 1.5, "cb3ff8000000000000", 1.5],
  ];
  for (const [method, input, expectedHex, expectedDecoded] of floatCases) {
    s.reset();
    s[method](input);
    assertEquals(toHexString(s.getBufferView()), expectedHex);
    assertEquals(deserialize(s.getBufferView()), expectedDecoded);
  }

  // Special floats round-trip
  assert(Number.isNaN(deserialize(serialize(NaN))));
  assertEquals(deserialize(serialize(Infinity)), Infinity);
  assertEquals(deserialize(serialize(-Infinity)), -Infinity);
  assert(
    Number.isNaN(
      deserialize(serialize(NaN, { serializeNumbersAsFloats: true })),
    ),
  );
  assertEquals(
    deserialize(serialize(Infinity, { serializeNumbersAsFloats: true })),
    Infinity,
  );
});

test("msgpack: Timestamp 96 sub-millisecond boundary and out-of-range handling", () => {
  const makeTimestamp96 = (sec: bigint, nsec: number): Uint8Array => {
    const w = new DataWriter({ bufferSize: 15 });
    w.addUint8(0xc7); // ext_8
    w.addUint8(12);
    w.addInt8(-1);
    w.addUint32(nsec);
    w.addBigInt64(sec);
    return w.getCopy();
  };

  // Max Date with sub-millisecond nsec >= 500_000 must not round up to Invalid Date
  const maxDate = deserialize(makeTimestamp96(8_640_000_000_000n, 500_001));
  assert(maxDate instanceof Date);
  assertEquals(maxDate.getTime(), 8_640_000_000_000_000);

  // Min Date with sub-millisecond nsec
  const minDate = deserialize(makeTimestamp96(-8_640_000_000_000n, 500_001));
  assert(minDate instanceof Date);
  assertEquals(minDate.getTime(), -8_640_000_000_000_000);

  // Negative timestamp with sub-second nsec
  const negHalfSec = deserialize(makeTimestamp96(-1n, 500_000_000));
  assert(negHalfSec instanceof Date);
  assertEquals(negHalfSec.getTime(), -500);

  // Out-of-range Timestamp 96 throws RangeError without extensionHandler
  for (const [sec, nsec] of [
    [2n ** 62n, 0],
    [-(2n ** 62n), 0],
    [8_640_000_000_000n, 1_000_000],
    [-8_640_000_000_001n, 999_999_999],
  ] as [bigint, number][]) {
    const bytes = makeTimestamp96(sec, nsec);
    assertThrows(() => deserialize(bytes), RangeError);

    // Delegates to extensionHandler with rewound DataReader when provided
    const decoded = deserialize(bytes, (type, data) => {
      assertEquals(type, -1);
      assertEquals(data.pos, 0);
      assertEquals(data.remainingSize, 12);
      const gotNsec = data.getUint32();
      const gotSec = data.getBigInt64();
      return { sec: gotSec, nsec: gotNsec };
    });
    assertEquals(decoded, { sec, nsec });
  }

  // Invalid nsec (>= 1e9) always throws even when extensionHandler is supplied
  const badNsec = makeTimestamp96(0n, 1_000_000_000);
  assertThrows(
    () => deserialize(badNsec, () => "should not be called"),
    Error,
    "Invalid MessagePack timestamp nanoseconds",
  );
});

test("msgpack: duplicate string keys decode to plain object (last wins)", () => {
  // fixmap(2) { "a": 1, "a": 2 }
  const dup = new Uint8Array([0x82, 0xa1, 0x61, 0x01, 0xa1, 0x61, 0x02]);
  const res = deserialize(dup);
  assert(!(res instanceof Map));
  assertEquals(res, { a: 2 });

  // Duplicate "__proto__" key stays safe own property with last value
  const protoKey = [0xa9, 0x5f, 0x5f, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x5f, 0x5f];
  const dupProto = new Uint8Array([0x82, ...protoKey, 0x01, ...protoKey, 0x02]);
  const resProto = deserialize(dupProto) as Record<string, unknown>;
  assert(!(resProto instanceof Map));
  assert(Object.prototype.hasOwnProperty.call(resProto, "__proto__"));
  assertEquals(
    Object.getOwnPropertyDescriptor(resProto, "__proto__")?.value,
    2,
  );
});

test("msgpack: validates 32-bit length before allocating buffer", () => {
  const s = new Serializer({ bufferSize: 16 });
  const fakeHuge = Object.create(Uint8Array.prototype) as Uint8Array;
  Object.defineProperty(fakeHuge, "byteLength", { value: 2 ** 32 });

  assertThrows(
    () => {
      s.addBinary(fakeHuge);
    },
    Error,
    "binary length exceeds",
  );
  assertEquals(s.getBufferView().buffer.byteLength, 16);

  assertThrows(
    () => {
      s.addExt(1, fakeHuge);
    },
    Error,
    "extension data length exceeds",
  );
  assertEquals(s.getBufferView().buffer.byteLength, 16);
});

test("msgpack: Serializer.add rolls back buffer position on errors", () => {
  const s = new Serializer();
  s.add("ok");
  const goodLen = s.getBufferView().byteLength;

  // Symbol inside array
  assertThrows(() => {
    s.add([1, 2, Symbol("bad")]);
  });
  assertEquals(s.getBufferView().byteLength, goodLen);

  // Cyclic reference
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  assertThrows(() => {
    s.add([1, cyclic]);
  });
  assertEquals(s.getBufferView().byteLength, goodLen);

  // Invalid Date inside object
  assertThrows(() => {
    s.add({ x: 1, d: new Date(NaN) });
  });
  assertEquals(s.getBufferView().byteLength, goodLen);

  // Out-of-range BigInt inside array
  assertThrows(() => {
    s.add([1, 2n ** 64n]);
  });
  assertEquals(s.getBufferView().byteLength, goodLen);

  // Subsequent writes still produce clean MessagePack
  s.add(42);
  const reader = new DataReader(s.getCopy());
  assertEquals(deserialize(reader), "ok");
  assertEquals(deserialize(reader), 42);
  assertEquals(reader.hasMoreData, false);

  // Fixed-size buffer overflow rollback
  const fixed = new Serializer({
    bufferSize: 4,
    automaticallyExtendBuffer: false,
  });
  fixed.add(7);
  assertThrows(() => {
    fixed.add([1, 2, 3, 4, 5]);
  });
  assertEquals(toHexString(fixed.getBufferView()), "07");
  assertEquals(deserialize(fixed.getBufferView()), 7);
});

test("msgpack: serialize right-sizes buffer and forwards options", () => {
  const small = serialize(42);
  assertEquals(small.byteLength, 1);
  assertEquals(small.buffer.byteLength, 1);

  const binInt8 = serialize(new Int8Array([-1, -2]), {
    transferTypedArraysAsBinary: true,
  });
  assertEquals(deserialize(binInt8), new Uint8Array([255, 254]));

  // Serializer partial constructor options & getCopy independence
  const s = new Serializer({ bufferSize: 16 });
  s.add("abc");
  const copy = s.getCopy();
  s.reset();
  s.add("xyz");
  assertEquals(deserialize(copy), "abc");
  assertEquals(deserialize(s.getBufferView()), "xyz");

  // nil (0xc0) intentionally decodes to undefined
  assertEquals(deserialize(Uint8Array.of(0xc0)), undefined);
  assertEquals(deserialize(serialize(null)), undefined);
});

test("msgpack: ASCII and non-ASCII strings across all header length boundaries", () => {
  const check = (str: string, expectedFirstByte: number) => {
    const encoded = serialize(str);
    assertEquals(encoded[0], expectedFirstByte);
    assertEquals(deserialize(encoded), str);
  };

  // Empty & short ASCII lengths (fixstr 0..31)
  for (let len = 0; len <= 31; len++) {
    check("a".repeat(len), 0xa0 | len);
  }
  // ASCII boundaries: 32, 48, 49, 255, 256, 65535, 65536
  check("a".repeat(32), 0xd9);
  check("a".repeat(48), 0xd9);
  check("a".repeat(49), 0xd9);
  check("a".repeat(255), 0xd9);
  check("a".repeat(256), 0xda);
  check("a".repeat(65535), 0xda);
  check("a".repeat(65536), 0xdb);

  // Non-ASCII strings crossing 31 -> 32, 255 -> 256, 65535 -> 65536 byte boundaries
  // 2-byte UTF-8 ("ä")
  check("ä".repeat(15) + "a", 0xa0 | 31); // 31 bytes (fixstr)
  check("ä".repeat(16), 0xd9); // 32 bytes (str_8, UTF-16 len 16 < 32)
  check("ä".repeat(127) + "a", 0xd9); // 255 bytes (str_8)
  check("ä".repeat(128), 0xda); // 256 bytes (str_16, UTF-16 len 128 <= 255)
  check("ä".repeat(32767) + "a", 0xda); // 65535 bytes (str_16)
  check("ä".repeat(32768), 0xdb); // 65536 bytes (str_32, UTF-16 len 32768 <= 65535)

  // 3-byte UTF-8 ("€")
  check("€".repeat(10) + "a", 0xa0 | 31); // 31 bytes (fixstr)
  check("€".repeat(11), 0xd9); // 33 bytes (str_8)
  check("€".repeat(85), 0xd9); // 255 bytes (str_8)
  check("€".repeat(85) + "a", 0xda); // 256 bytes (str_16)
  check("€".repeat(21845), 0xda); // 65535 bytes (str_16)
  check("€".repeat(21845) + "a", 0xdb); // 65536 bytes (str_32)

  // 4-byte UTF-8 surrogate pairs ("😀")
  check("😀".repeat(7) + "aaa", 0xa0 | 31); // 31 bytes (fixstr)
  check("😀".repeat(8), 0xd9); // 32 bytes (str_8)
  check("😀".repeat(63) + "aaa", 0xd9); // 255 bytes (str_8)
  check("😀".repeat(64), 0xda); // 256 bytes (str_16)
  check("😀".repeat(16383) + "aaa", 0xda); // 65535 bytes (str_16)
  check("😀".repeat(16384), 0xdb); // 65536 bytes (str_32)

  // ASCII prefix with non-ASCII character at the very end
  check("a".repeat(29) + "ä", 0xa0 | 31);
  check("a".repeat(30) + "ä", 0xd9);
  check("a".repeat(46) + "ä", 0xd9);

  // Leading UTF-8 BOM round-trips unchanged
  check("\uFEFFhello", 0xa0 | 8);

  // Fixed-size buffer fits actual UTF-8 length even when 3x worst-case exceeds capacity
  const fixed = new Serializer({
    bufferSize: 5,
    automaticallyExtendBuffer: false,
  });
  fixed.addString("äbc"); // 1 header + 4 UTF-8 bytes = 5 bytes
  assertEquals(deserialize(fixed.getBufferView()), "äbc");
  fixed.reset();
  assertThrows(() => {
    fixed.addString("äbcd"); // 1 header + 5 UTF-8 bytes = 6 bytes > 5
  }, RangeError);
});

test("msgpack: invalid UTF-8 is rejected on decode (short and long)", () => {
  const invalidPayloads: Uint8Array[] = [
    Uint8Array.of(0x80), // stray continuation byte
    Uint8Array.of(0xff), // invalid byte
    Uint8Array.of(0x61, 0x62, 0xc3), // truncated 2-byte sequence after ASCII
    Uint8Array.of(0xc3, 0x28), // invalid 2-byte continuation
    Uint8Array.of(0xc0, 0xaf), // overlong encoding
    Uint8Array.of(0xed, 0xa0, 0x80), // UTF-8 encoded lone surrogate
    Uint8Array.of(0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x80), // invalid byte after ASCII prefix
  ];

  for (const payload of invalidPayloads) {
    // fixstr (fatal TextDecoder)
    const msg = new Uint8Array(1 + payload.length);
    msg[0] = 0xa0 | payload.length;
    msg.set(payload, 1);
    assertThrows(() => deserialize(msg), TypeError);

    // DataReader position must be preserved on invalid UTF-8
    const reader = new DataReader(msg);
    assertThrows(() => deserialize(reader), TypeError);
    assertEquals(reader.pos, 0);
  }

  // Long string (str_8) with invalid UTF-8 byte at the end
  const longBad = new Uint8Array(2 + 80);
  longBad[0] = 0xd9;
  longBad[1] = 80;
  longBad.fill(0x61, 2, 81);
  longBad[81] = 0xff;
  assertThrows(() => deserialize(longBad), TypeError);
});

test("msgpack: re-entrant serialize and deserialize work cleanly", () => {
  // Re-entrant serialize() inside a property getter
  const obj = {
    a: "before",
    get nested(): Uint8Array {
      return serialize({ inner: "hello", count: 7 });
    },
    b: "after",
  };
  const encoded = serialize(obj);
  const decoded = deserialize(encoded) as {
    a: string;
    nested: Uint8Array;
    b: string;
  };
  assertEquals(decoded.a, "before");
  assertEquals(decoded.b, "after");
  assertEquals(deserialize(decoded.nested), { inner: "hello", count: 7 });

  // Throwing inside a re-entrant getter must not leave sharedSerializer stuck in-use
  const badObj = {
    get boom(): unknown {
      serialize("nested-ok");
      throw new Error("getter exploded");
    },
  };
  assertThrows(() => serialize(badObj), Error, "getter exploded");
  assertEquals(deserialize(serialize({ ok: true })), { ok: true });

  // Large payload (> 64 KiB) triggers shrink of sharedSerializer without breaking subsequent calls
  const big = new Uint8Array(100 * 1024).fill(0x3c);
  assertEquals(deserialize(serialize(big)), big);
  const tiny = serialize("ok");
  assertEquals(tiny.byteLength, 3);
  assertEquals(tiny.buffer.byteLength, 3);
  assertEquals(deserialize(tiny), "ok");

  // Re-entrant deserialize() inside an extensionHandler
  const innerBytes = serialize({ nested: [1, 2, 3] });
  const s = new Serializer();
  s.addExt(10, innerBytes);
  const outerDecoded = deserialize(s.getCopy(), (type, data) => {
    assertEquals(type, 10);
    return deserialize(data.getUint8Array(data.remainingSize));
  });
  assertEquals(outerDecoded, { nested: [1, 2, 3] });
});

test("msgpack: deep non-cyclic DAG and deep cyclic structures (> 16 depth)", () => {
  // Build a 24-level deep tree with a shared non-cyclic leaf object
  const sharedLeaf = { leaf: 42 };
  let deep: Record<string, unknown> = { a: sharedLeaf, b: sharedLeaf };
  for (let i = 0; i < 24; i++) {
    deep = { level: i, child: deep };
  }
  const roundTripped = deserialize(serialize(deep));
  assertEquals(roundTripped, deep);

  // Build a 24-level deep cyclic structure pointing back near the root
  const root: Record<string, unknown> = { level: 0 };
  let cur = root;
  for (let i = 1; i < 24; i++) {
    const next: Record<string, unknown> = { level: i };
    cur.child = next;
    cur = next;
  }
  cur.back = root;
  assertThrows(() => serialize(root), Error, "cyclic");

  // Build a 24-level deep cyclic structure pointing back past depth 16
  let target: Record<string, unknown> = {};
  const root2: Record<string, unknown> = { level: 0 };
  let cur2 = root2;
  for (let i = 1; i < 24; i++) {
    const next: Record<string, unknown> = { level: i };
    cur2.child = next;
    cur2 = next;
    if (i === 18) target = next;
  }
  cur2.back = target;
  assertThrows(() => serialize(root2), Error, "cyclic");
});

test("msgpack: mapMode auto with mixed string, number, digit-string, and __proto__ keys", () => {
  // 1. Plain strings including empty string and __proto__ stay a safe plain object
  const protoKey = [0xa9, 0x5f, 0x5f, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x5f, 0x5f];
  const strAndProto = new Uint8Array([
    0x83,
    0xa0, // ""
    0x01,
    ...protoKey,
    0x81,
    0xa1,
    0x78,
    0xc3, // { x: true }
    0xa1,
    0x61,
    0x02,
  ]);
  const plainObj = deserialize(strAndProto, undefined, {
    mapMode: "auto",
  }) as Record<string, unknown>;
  assert(!(plainObj instanceof Map));
  assertEquals(plainObj[""], 1);
  assertEquals(plainObj.a, 2);
  assert(Object.prototype.hasOwnProperty.call(plainObj, "__proto__"));
  assertEquals(Object.getOwnPropertyDescriptor(plainObj, "__proto__")?.value, {
    x: true,
  });
  assertEquals(({} as Record<string, unknown>).x, undefined);

  // 2. __proto__ followed by non-string key falls back to Map safely
  const protoThenBool = new Uint8Array([
    0x82,
    ...protoKey,
    0x07,
    0xc3, // true
    0x08,
  ]);
  const protoMap = deserialize(protoThenBool, undefined, { mapMode: "auto" });
  assert(protoMap instanceof Map);
  assertEquals(
    [...protoMap.entries()],
    [
      ["__proto__", 7],
      [true, 8],
    ],
  );

  // 3. Mixed non-digit string, digit-string, number, and non-string preserves types and order
  const complexBytes = serialize(
    new Map<unknown, unknown>([
      ["b", 1],
      ["1", "str-one"],
      [1, "num-one"],
      ["a", 4],
      [undefined, "nil"],
    ]),
  );
  const complexMap = deserialize(complexBytes, undefined, { mapMode: "auto" });
  assert(complexMap instanceof Map);
  assertEquals(
    [...complexMap.entries()],
    [
      ["b", 1],
      ["1", "str-one"],
      [1, "num-one"],
      ["a", 4],
      [undefined, "nil"],
    ],
  );

  // 4. Duplicate string key across prefix and tail before Map fallback matches new Map(entries)
  const dupMixedBytes = new Uint8Array([
    0x84,
    0xa1,
    0x61, // "a"
    0x01,
    0x00, // 0
    0xa4,
    0x7a,
    0x65,
    0x72,
    0x6f, // "zero"
    0xa1,
    0x61, // "a"
    0x02,
    0xc3, // true
    0x03,
  ]);
  const dupMixedMap = deserialize(dupMixedBytes, undefined, {
    mapMode: "auto",
  });
  assert(dupMixedMap instanceof Map);
  assertEquals(
    [...dupMixedMap.entries()],
    [
      ["a", 2],
      [0, "zero"],
      [true, 3],
    ],
  );

  // 5. Mixed string, number, and __proto__ keys (no non-string/number) decode to safe plain object
  const numAndProto = new Uint8Array([
    0x83,
    0x01,
    0xa3,
    0x6f,
    0x6e,
    0x65, // 1: "one"
    ...protoKey,
    0x2a, // "__proto__": 42
    0xa1,
    0x6b,
    0x09, // "k": 9
  ]);
  const numProtoObj = deserialize(numAndProto, undefined, {
    mapMode: "auto",
  }) as Record<string | number, unknown>;
  assert(!(numProtoObj instanceof Map));
  assertEquals(numProtoObj[1], "one");
  assertEquals(numProtoObj.k, 9);
  assert(Object.prototype.hasOwnProperty.call(numProtoObj, "__proto__"));
  assertEquals(
    Object.getOwnPropertyDescriptor(numProtoObj, "__proto__")?.value,
    42,
  );
});

test("msgpack: SharedArrayBuffer-backed Uint8Array decodes ASCII and UTF-8 strings", () => {
  const encoded = serialize({ ascii: "hello", utf8: "Büro 🌡️" });
  const sab = new SharedArrayBuffer(encoded.byteLength);
  const view = new Uint8Array(sab);
  view.set(encoded);
  assertEquals(deserialize(view), { ascii: "hello", utf8: "Büro 🌡️" });
});

test("msgpack: Serializer snapshots self-aliased views before buffer transfer growth", () => {
  // addBinary with self-view triggering resize
  const sBin = new Serializer({ bufferSize: 8 });
  sBin.addBinary(new Uint8Array([1, 2, 3, 4])); // 6 bytes
  const firstBin = sBin.getCopy();
  sBin.addBinary(sBin.getBufferView()); // grows past 8 bytes via transfer()
  const binReader = new DataReader(sBin.getCopy());
  assertEquals(deserialize(binReader), new Uint8Array([1, 2, 3, 4]));
  assertEquals(deserialize(binReader), firstBin);
  assertEquals(binReader.hasMoreData, false);

  // addExt with self-view triggering resize
  const sExt = new Serializer({ bufferSize: 8 });
  sExt.addBinary(new Uint8Array([9, 8, 7, 6])); // 6 bytes
  const firstExt = sExt.getCopy();
  sExt.addExt(5, sExt.getBufferView()); // grows past 8 bytes via transfer()
  const extReader = new DataReader(sExt.getCopy());
  assertEquals(deserialize(extReader), new Uint8Array([9, 8, 7, 6]));
  assertEquals(
    deserialize(extReader, (type, data) => ({
      type,
      bytes: data.getUint8Array(data.remainingSize),
    })),
    { type: 5, bytes: firstExt },
  );
  assertEquals(extReader.hasMoreData, false);

  // add() with self-view Uint8Array and non-Uint8Array TypedArray triggering resize
  const sAdd = new Serializer({ bufferSize: 8 });
  sAdd.add(new Uint8Array([10, 20, 30, 40])); // 6 bytes
  const firstAdd = sAdd.getCopy();
  sAdd.add(sAdd.getBufferView());
  const addReader = new DataReader(sAdd.getCopy());
  assertEquals(deserialize(addReader), new Uint8Array([10, 20, 30, 40]));
  assertEquals(deserialize(addReader), firstAdd);
  assertEquals(addReader.hasMoreData, false);

  const sTyped = new Serializer({ bufferSize: 8 });
  sTyped.add(new Uint8Array([1, 0, 2, 0])); // 6 bytes
  const selfInt16 = new Int16Array(sTyped.getBufferView().buffer, 0, 3);
  const expectedInts = Array.from(selfInt16);
  sTyped.add(selfInt16); // grows past 8 bytes via transfer() while iterating
  const typedReader = new DataReader(sTyped.getCopy());
  assertEquals(deserialize(typedReader), new Uint8Array([1, 0, 2, 0]));
  assertEquals(deserialize(typedReader), expectedInts);
  assertEquals(typedReader.hasMoreData, false);
});

test("msgpack: serialize() strictly drops sharedSerializer when 3x UTF-8 reserve exceeds 64 KiB", () => {
  // Start from a clean sharedSerializer state.
  serialize(new Uint8Array(100 * 1024));

  const transferSpy = vi.spyOn(ArrayBuffer.prototype, "transfer");
  try {
    // 12 KiB ASCII string: 3x UTF-8 reserve grows the 2048-byte buffer to
    // 36_867 bytes (<= 64 KiB), so sharedSerializer is retained.
    const s12k = "a".repeat(12 * 1024);
    assertEquals(deserialize(serialize(s12k)), s12k);
    assertEquals(transferSpy.mock.calls, [[12 * 1024 * 3 + 3]]);

    // Follow-up 4 KiB string (needs 12_291 bytes <= 36_867) reuses the
    // retained sharedSerializer without growing.
    transferSpy.mockClear();
    const s4k = "x".repeat(4 * 1024);
    assertEquals(deserialize(serialize(s4k)), s4k);
    assertEquals(transferSpy.mock.calls, []);

    // 14 KiB ASCII string: encoded output is <= 16 KiB (14_339 bytes), yet
    // 3x UTF-8 reserve (43_011 bytes > 36_867) doubles the backing buffer to
    // 73_734 bytes (> 64 KiB). sharedSerializer must be dropped afterward.
    transferSpy.mockClear();
    const s14k = "b".repeat(14 * 1024);
    const encoded14k = serialize(s14k);
    assert(encoded14k.byteLength <= 16 * 1024);
    assertEquals(deserialize(encoded14k), s14k);
    assertEquals(transferSpy.mock.calls, [[(12 * 1024 * 3 + 3) * 2]]);

    // Follow-up 2 KiB string (needs 6_147 bytes > 2048) must allocate a fresh
    // 2048-byte sharedSerializer and grow it, proving the 73_734-byte buffer
    // was dropped rather than retained.
    transferSpy.mockClear();
    const s2k = "c".repeat(2 * 1024);
    assertEquals(deserialize(serialize(s2k)), s2k);
    assertEquals(transferSpy.mock.calls, [[2 * 1024 * 3 + 3]]);
  } finally {
    transferSpy.mockRestore();
  }
});
