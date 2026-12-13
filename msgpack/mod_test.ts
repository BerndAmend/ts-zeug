/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import { expect, test, vi } from "vitest";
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
        1,
        2,
        3,
        4,
        5,
        6,
        7,
        8,
        9,
        0,
        1,
        2,
        3,
        4,
        5,
        6,
        7,
        8,
        9,
        0,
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

  // timestamp 96: dates before the epoch (negative seconds)
  const d96 = new Date(-12345 * 1000);
  assertEquals(deserialize(serialize(d96)), d96);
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
  s.addFloat32(42);
  assertEquals(toHexString(s.getBufferView()), "2a");
  assertEquals(deserialize(s.getBufferView()), 42);

  s.reset();
  s.addFloat32(0);
  assertEquals(toHexString(s.getBufferView()), "00");
  assertEquals(deserialize(s.getBufferView()), 0);

  s.reset();
  s.addFloat32(-0);
  assertEquals(toHexString(s.getBufferView()), "00");
  assertEquals(deserialize(s.getBufferView()), 0);

  s.reset();
  s.addFloat32(-12);
  assertEquals(toHexString(s.getBufferView()), "f4");
  assertEquals(deserialize(s.getBufferView()), -12);

  s.reset();
  s.addFloat32(1.5);
  assertEquals(toHexString(s.getBufferView()), "ca3fc00000");
  assertEquals(deserialize(s.getBufferView()), 1.5);

  s.reset();
  s.addFloat64(42);
  assertEquals(toHexString(s.getBufferView()), "2a");
  assertEquals(deserialize(s.getBufferView()), 42);

  s.reset();
  s.addFloat64(0);
  assertEquals(toHexString(s.getBufferView()), "00");
  assertEquals(deserialize(s.getBufferView()), 0);

  s.reset();
  s.addFloat64(-0);
  assertEquals(toHexString(s.getBufferView()), "00");
  assertEquals(deserialize(s.getBufferView()), 0);

  s.reset();
  s.addFloat64(-12);
  assertEquals(toHexString(s.getBufferView()), "f4");
  assertEquals(deserialize(s.getBufferView()), -12);

  s.reset();
  s.addFloat64(1.5);
  assertEquals(toHexString(s.getBufferView()), "cb3ff8000000000000");
  assertEquals(deserialize(s.getBufferView()), 1.5);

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
  for (
    const [sec, nsec] of [
      [2n ** 62n, 0],
      [-(2n ** 62n), 0],
      [8_640_000_000_000n, 1_000_000],
      [-8_640_000_000_001n, 999_999_999],
    ] as [bigint, number][]
  ) {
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
  const spy = vi.spyOn(DataWriter.prototype, "ensureBufferSize");
  try {
    const fakeHuge = Object.create(Uint8Array.prototype) as Uint8Array;
    Object.defineProperty(fakeHuge, "byteLength", { value: 2 ** 32 });

    assertThrows(
      () => {
        s.addBinary(fakeHuge);
      },
      Error,
      "binary length exceeds",
    );
    expect(spy).not.toHaveBeenCalled();

    assertThrows(
      () => {
        s.addExt(1, fakeHuge);
      },
      Error,
      "extension data length exceeds",
    );
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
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
