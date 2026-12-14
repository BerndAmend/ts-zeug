/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import vm from "node:vm";
import { expect, test, vi } from "vitest";
import { assertEquals, assertRejects, assertThrows } from "../test_util.ts";
import {
  abortable,
  DataReader,
  DataWriter,
  deadline,
  delay,
  intoUint8Array,
  nanoid,
  toHexString,
} from "./mod.ts";

test("deadline and abortable reject even when the reason cannot be converted to a string", async () => {
  const reason: unknown = Object.create(null);
  const signal = new AbortController().signal;
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Test an arbitrary rejection reason.
  const rejected = Promise.reject(reason);
  await expect(deadline(rejected, 100)).rejects.toHaveProperty("cause", reason);
  await expect(abortable(rejected, signal)).rejects.toHaveProperty(
    "cause",
    reason,
  );
});

test("intoUint8Array works for Uint8Array", () => {
  const arr = new Uint8Array([1, 2, 3]);
  const result = intoUint8Array(arr);
  assertEquals(result, arr);
});

test("intoUint8Array works for ArrayBuffer", () => {
  const buf = new ArrayBuffer(3);
  const view = new Uint8Array(buf);
  view.set([1, 2, 3]);
  const result = intoUint8Array(buf);
  assertEquals(Array.from(result), [1, 2, 3]);
});

test("toHexString returns correct hex value", () => {
  const arr = [0, 15, 255];
  const hex = toHexString(arr);
  assertEquals(hex, "000fff");
});

test("nanoid returns correct length and URL-safe alphabet", () => {
  const id = nanoid(10);
  assertEquals(typeof id, "string");
  assertEquals(id.length, 10);
  expect(id).toMatch(/^[0-9a-zA-Z_-]{10}$/);
  assertEquals(nanoid().length, 21);
});

test("DataWriter and DataReader: all types roundtrip", () => {
  const writer = new DataWriter({
    bufferSize: 128,
    automaticallyExtendBuffer: true,
  });

  // Unsigned
  writer.addUint8(255);
  writer.addUint16(65535);
  writer.addUint32(0x89abcdef);
  writer.addUint64(0x89abcdef);
  writer.addUint64(Number.MAX_SAFE_INTEGER);

  // Signed
  writer.addInt8(127);
  writer.addInt16(32767);
  writer.addInt32(0x77abcdef);
  writer.addInt64(0x77abcdef);
  writer.addInt64(Number.MAX_SAFE_INTEGER);
  writer.addInt8(-128);
  writer.addInt16(-32768);
  writer.addInt32(-2147483648);
  writer.addInt64(-2147483648);
  writer.addInt64(Number.MIN_SAFE_INTEGER);

  // BigInt
  writer.addBigUint64(2n ** 64n - 1n);
  writer.addBigInt64(2n ** 62n);
  writer.addBigInt64(-(2n ** 62n));

  // BigUint for reading them with getBigUintOrUint64
  writer.addBigUint64(2n ** 64n - 1n);
  writer.addBigUint64(2n ** 52n);
  writer.addBigUint64(2n ** 53n - 1n);
  // BigInt for reading them with getBigIntOrInt64
  writer.addBigInt64(2n ** 63n - 1n);
  writer.addBigInt64(2n ** 52n);
  writer.addBigInt64(-(2n ** 62n));
  writer.addBigInt64(-(2n ** 52n));

  // Float
  writer.addFloat32(1.2345);
  writer.addFloat64(-9.87654321);

  // String
  const str = "Hello, 世界";
  const encodedString = new TextEncoder().encode(str);
  writer.addArray(encodedString);

  // Array
  writer.addArray([10, 20, 30]);

  // Binary
  const bin = new Uint8Array([7, 8, 9]);
  writer.addArray(bin);

  const buf = writer.getBufferView();
  const reader = new DataReader(buf);

  // Unsigned
  assertEquals(reader.getUint8(), 255);
  assertEquals(reader.getUint16(), 65535);
  assertEquals(reader.getUint32(), 0x89abcdef);
  assertEquals(reader.getUint64(), 0x89abcdef);
  assertEquals(reader.getUint64(), Number.MAX_SAFE_INTEGER);

  // Signed
  assertEquals(reader.getInt8(), 127);
  assertEquals(reader.getInt16(), 32767);
  assertEquals(reader.getInt32(), 0x77abcdef);
  assertEquals(reader.getInt64(), 0x77abcdef);
  assertEquals(reader.getInt64(), Number.MAX_SAFE_INTEGER);
  assertEquals(reader.getInt8(), -128);
  assertEquals(reader.getInt16(), -32768);
  assertEquals(reader.getInt32(), -2147483648);
  assertEquals(reader.getInt64(), -2147483648);
  assertEquals(reader.getInt64(), Number.MIN_SAFE_INTEGER);

  // BigInt / BigUint
  assertEquals(reader.getBigUint64(), 2n ** 64n - 1n);
  assertEquals(reader.getBigInt64(), 2n ** 62n);
  assertEquals(reader.getBigInt64(), -(2n ** 62n));

  assertEquals(reader.getBigUintOrUint64(), 2n ** 64n - 1n);
  assertEquals(reader.getBigUintOrUint64(), 2 ** 52);
  assertEquals(reader.getBigUintOrUint64(), 2 ** 53 - 1);

  assertEquals(reader.getBigIntOrInt64(), 2n ** 63n - 1n);
  assertEquals(reader.getBigIntOrInt64(), 2 ** 52);
  assertEquals(reader.getBigIntOrInt64(), -(2n ** 62n));
  assertEquals(reader.getBigIntOrInt64(), -(2 ** 52));

  // Float
  assertEquals(Math.abs(reader.getFloat32() - 1.2345) < 1e-6, true);
  assertEquals(Math.abs(reader.getFloat64() + 9.87654321) < 1e-10, true);

  // String
  assertEquals(reader.getUTF8String(encodedString.length), str);

  // Array
  assertEquals(Array.from(reader.getUint8Array(3)), [10, 20, 30]);

  // Binary
  assertEquals(reader.getUint8Array(3), bin);
});

test("DataReader: getDataReader returns correct slice", () => {
  const arr = new Uint8Array([1, 2, 3, 4, 5]);
  const reader = new DataReader(arr);
  reader.getUint8();
  const sub = reader.getDataReader(2);
  assertEquals(sub.getUint8(), 2);
  assertEquals(sub.getUint8(), 3);
  assertEquals(sub.byteLength, 2);
});

test("DataReader: reading out of bounds throws", () => {
  const arr = new Uint8Array([1, 2, 3]);
  const reader = new DataReader(arr);
  assertThrows(() => reader.getUint32());
  assertThrows(() => reader.getFloat64());
  assertThrows(() => reader.getUTF8String(10));
  assertThrows(() => reader.getUint8Array(10));
  assertThrows(() => reader.getDataReader(10));
});

test("DataWriter: buffer grows automatically", () => {
  const writer = new DataWriter({
    bufferSize: 2,
    automaticallyExtendBuffer: true,
  });
  for (let i = 0; i < 100; ++i) {
    writer.addUint8(i);
  }
  const buf = writer.getBufferView();
  assertEquals(buf.length, 100);
  assertEquals(buf[0], 0);
  assertEquals(buf[99], 99);
});

test("DataWriter: buffer does not grow if not allowed", () => {
  const writer = new DataWriter({
    bufferSize: 2,
    automaticallyExtendBuffer: false,
  });
  writer.addUint16(1);
  assertThrows(() => {
    writer.addUint8(2);
  });
});

test("DataReader: subarray and slice", () => {
  const arr = new Uint8Array([1, 2, 3, 4, 5]);
  const reader = new DataReader(arr);
  const sub = reader.getUint8Array(3);
  assertEquals(Array.from(sub), [1, 2, 3]);
  assertEquals(reader.getUint8(), 4);
  assertEquals(reader.getUint8(), 5);
});

test("intoUint8Array works for SharedArrayBuffer", () => {
  const sab = new SharedArrayBuffer(4);
  const view = new Uint8Array(sab);
  view.set([10, 20, 30, 40]);
  const result = intoUint8Array(sab);
  assertEquals(Array.from(result), [10, 20, 30, 40]);
});

test("DataWriter and DataReader: large buffer handling", () => {
  const size = 100_000;
  const writer = new DataWriter({
    bufferSize: 16,
    automaticallyExtendBuffer: true,
  });

  // Write a large amount of data
  for (let i = 0; i < size; i++) {
    writer.addUint8(i & 0xff);
  }

  assertEquals(writer.pos, size);
  const buf = writer.getBufferView();
  assertEquals(buf.length, size);

  const reader = new DataReader(buf);
  for (let i = 0; i < size; i++) {
    assertEquals(reader.getUint8(), i & 0xff);
  }
  assertEquals(reader.hasMoreData, false);
});

test("DataWriter and DataReader: big-endian is the default", () => {
  const writer = new DataWriter({ bufferSize: 8 });
  assertEquals(writer.littleEndian, false);
  writer.addUint16(0x0102);
  writer.addUint16(0x0304);
  writer.addUint16(0x0506);
  writer.addUint16(0x0708);
  assertEquals(Array.from(writer.getBufferView()), [1, 2, 3, 4, 5, 6, 7, 8]);

  const reader = new DataReader(writer.getBufferView());
  assertEquals(reader.littleEndian, false);
  assertEquals(reader.getUint16(), 0x0102);
  assertEquals(reader.getUint16(), 0x0304);
  assertEquals(reader.getUint16(), 0x0506);
  assertEquals(reader.getUint16(), 0x0708);

  // buffer does not grow by default when writing beyond its capacity
  assertThrows(() => {
    writer.addUint8(1);
  });
});

test("DataWriter littleEndian: bytes are the reverse of big-endian", () => {
  const writes: ((w: DataWriter) => void)[] = [
    (w) => {
      w.addUint16(0x1234);
    },
    (w) => {
      w.addInt16(-2);
    },
    (w) => {
      w.addUint32(0x89abcdef);
    },
    (w) => {
      w.addInt32(-2147483648);
    },
    (w) => {
      w.addUint64(Number.MAX_SAFE_INTEGER);
    },
    (w) => {
      w.addInt64(Number.MIN_SAFE_INTEGER);
    },
    (w) => {
      w.addFloat32(1.0);
    },
    (w) => {
      w.addFloat64(-1.5);
    },
    (w) => {
      w.addBigUint64(0x0102030405060708n);
    },
    (w) => {
      w.addBigInt64(-0x0102030405060708n);
    },
  ];
  for (const add of writes) {
    const be = new DataWriter({
      bufferSize: 16,
      automaticallyExtendBuffer: true,
    });
    add(be);
    const le = new DataWriter({
      bufferSize: 16,
      automaticallyExtendBuffer: true,
      littleEndian: true,
    });
    add(le);
    const beBytes = Array.from(be.getBufferView());
    const leBytes = Array.from(le.getBufferView());
    assertEquals(leBytes, beBytes.slice().reverse());
    assertEquals(beBytes.length, leBytes.length);
  }
});

test("DataReader littleEndian: reads hand-crafted little-endian bytes", () => {
  const bytes = new Uint8Array([
    0x34,
    0x12, // uint16 0x1234
    0xfe,
    0xff, // int16 -2
    0x78,
    0x56,
    0x34,
    0x12, // uint32 0x12345678
    0x18,
    0xfc,
    0xff,
    0xff, // int32 -1000
    0x00,
    0x00,
    0x80,
    0x3f, // float32 1.0
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0xf8,
    0xbf, // float64 -1.5
  ]);
  const reader = new DataReader(bytes, undefined, undefined, true);
  assertEquals(reader.getUint16(), 0x1234);
  assertEquals(reader.getInt16(), -2);
  assertEquals(reader.getUint32(), 0x12345678);
  assertEquals(reader.getInt32(), -1000);
  assertEquals(reader.getFloat32(), 1.0);
  assertEquals(reader.getFloat64(), -1.5);
  assertEquals(reader.pos, 24);
  assertEquals(reader.hasMoreData, false);

  // the same buffer interpreted as big-endian gives complementary results
  const beReader = new DataReader(bytes);
  assertEquals(beReader.getUint16(), 0x3412);
  assertEquals(beReader.getInt16(), -257);
});

test("DataReader littleEndian: reads 64-bit values", () => {
  // 0x0102030405060708 stored little-endian (least significant byte first)
  const a = new DataReader(
    new Uint8Array([0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01]),
    undefined,
    undefined,
    true,
  );
  assertEquals(a.getBigUint64(), 0x0102030405060708n);

  // -2 as little-endian
  const b = new DataReader(
    new Uint8Array([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    undefined,
    undefined,
    true,
  );
  assertEquals(b.getBigInt64(), -2n);
  const bNum = new DataReader(
    new Uint8Array([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    undefined,
    undefined,
    true,
  );
  assertEquals(bNum.getInt64(), -2);

  // 2^63 has the sign bit set: unsigned vs signed interpretation differs
  const signBitBytes = new Uint8Array([
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80,
  ]);
  const c = new DataReader(signBitBytes, undefined, undefined, true);
  assertEquals(c.getBigUint64(), 2n ** 63n);
  const d = new DataReader(signBitBytes, undefined, undefined, true);
  assertEquals(d.getBigInt64(), -(2n ** 63n));

  // Number.MAX_SAFE_INTEGER stored little-endian
  const e = new DataReader(
    new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x1f, 0x00]),
    undefined,
    undefined,
    true,
  );
  assertEquals(e.getUint64(), Number.MAX_SAFE_INTEGER);
});

test("DataReader littleEndian: getBigUintOrUint64/getBigIntOrInt64 return number for safe ints and BigInt outside safe range", () => {
  const writer = new DataWriter({
    bufferSize: 128,
    automaticallyExtendBuffer: true,
    littleEndian: true,
  });
  writer.addUint64(0);
  writer.addUint64(5);
  writer.addUint64(Number.MAX_SAFE_INTEGER);
  writer.addBigUint64(2n ** 53n);
  writer.addBigUint64(2n ** 64n - 1n);

  writer.addInt64(0);
  writer.addInt64(-3);
  writer.addInt64(Number.MAX_SAFE_INTEGER);
  writer.addBigInt64(2n ** 53n);
  writer.addInt64(-(2 ** 53 - 2 ** 32));
  writer.addInt64(-(2 ** 53 - 2 ** 32) - 1);
  writer.addInt64(Number.MIN_SAFE_INTEGER);
  writer.addBigInt64(-(2n ** 53n));
  writer.addBigInt64(-(2n ** 63n));

  const reader = new DataReader(
    writer.getBufferView(),
    undefined,
    undefined,
    true,
  );
  assertEquals(reader.getBigUintOrUint64(), 0);
  assertEquals(reader.getBigUintOrUint64(), 5);
  assertEquals(reader.getBigUintOrUint64(), Number.MAX_SAFE_INTEGER);
  assertEquals(reader.getBigUintOrUint64(), 2n ** 53n);
  assertEquals(reader.getBigUintOrUint64(), 2n ** 64n - 1n);

  assertEquals(reader.getBigIntOrInt64(), 0);
  assertEquals(reader.getBigIntOrInt64(), -3);
  assertEquals(reader.getBigIntOrInt64(), Number.MAX_SAFE_INTEGER);
  assertEquals(reader.getBigIntOrInt64(), 2n ** 53n);
  assertEquals(reader.getBigIntOrInt64(), -(2 ** 53 - 2 ** 32));
  assertEquals(reader.getBigIntOrInt64(), -(2 ** 53 - 2 ** 32) - 1);
  assertEquals(reader.getBigIntOrInt64(), Number.MIN_SAFE_INTEGER);
  assertEquals(reader.getBigIntOrInt64(), -(2n ** 53n));
  assertEquals(reader.getBigIntOrInt64(), -(2n ** 63n));
  assertEquals(reader.hasMoreData, false);
});

test("DataReader littleEndian: getDataReader inherits endianness", () => {
  const writer = new DataWriter({
    bufferSize: 16,
    littleEndian: true,
  });
  writer.addUint16(0x0102);
  writer.addUint32(0x01020304);
  const reader = new DataReader(
    writer.getBufferView(),
    undefined,
    undefined,
    true,
  );
  const sub = reader.getDataReader(2);
  assertEquals(sub.littleEndian, true);
  assertEquals(sub.getUint16(), 0x0102);
  // parent reader continues little-endian after the sub-reader
  assertEquals(reader.getUint32(), 0x01020304);
});

test("DataWriter littleEndian: buffer grows while keeping byte order", () => {
  const writer = new DataWriter({
    bufferSize: 8,
    automaticallyExtendBuffer: true,
    littleEndian: true,
  });
  writer.addUint8(0xaa);
  writer.addUint16(0x1234);
  writer.addBigUint64(0x0102030405060708n);
  writer.addUint64(Number.MAX_SAFE_INTEGER);
  writer.addInt64(Number.MIN_SAFE_INTEGER);
  const reader = new DataReader(
    writer.getBufferView(),
    undefined,
    undefined,
    true,
  );
  assertEquals(reader.getUint8(), 0xaa);
  assertEquals(reader.getUint16(), 0x1234);
  assertEquals(reader.getBigUint64(), 0x0102030405060708n);
  assertEquals(reader.getUint64(), Number.MAX_SAFE_INTEGER);
  assertEquals(reader.getInt64(), Number.MIN_SAFE_INTEGER);
  assertEquals(reader.hasMoreData, false);
});

test("DataWriter and DataReader: little-endian roundtrip", () => {
  const writer = new DataWriter({
    bufferSize: 128,
    automaticallyExtendBuffer: true,
    littleEndian: true,
  });

  // Unsigned
  writer.addUint8(255);
  writer.addUint16(65535);
  writer.addUint32(0x89abcdef);
  writer.addUint64(0x89abcdef);
  writer.addUint64(Number.MAX_SAFE_INTEGER);

  // Signed
  writer.addInt8(127);
  writer.addInt16(32767);
  writer.addInt32(0x77abcdef);
  writer.addInt64(0x77abcdef);
  writer.addInt64(Number.MAX_SAFE_INTEGER);
  writer.addInt8(-128);
  writer.addInt16(-32768);
  writer.addInt32(-2147483648);
  writer.addInt64(-2147483648);
  writer.addInt64(Number.MIN_SAFE_INTEGER);

  // BigInt
  writer.addBigUint64(2n ** 64n - 1n);
  writer.addBigInt64(2n ** 62n);
  writer.addBigInt64(-(2n ** 62n));

  // Values read back with getBigUintOrUint64/getBigIntOrInt64
  writer.addBigUint64(2n ** 64n - 1n);
  writer.addBigUint64(2n ** 52n);
  writer.addBigUint64(2n ** 53n - 1n);
  writer.addBigInt64(2n ** 63n - 1n);
  writer.addBigInt64(2n ** 52n);
  writer.addBigInt64(-(2n ** 62n));
  writer.addBigInt64(-(2n ** 52n));

  // Float
  writer.addFloat32(1.2345);
  writer.addFloat64(-9.87654321);

  const reader = new DataReader(
    writer.getBufferView(),
    undefined,
    undefined,
    true,
  );
  assertEquals(reader.littleEndian, true);

  // Unsigned
  assertEquals(reader.getUint8(), 255);
  assertEquals(reader.getUint16(), 65535);
  assertEquals(reader.getUint32(), 0x89abcdef);
  assertEquals(reader.getUint64(), 0x89abcdef);
  assertEquals(reader.getUint64(), Number.MAX_SAFE_INTEGER);

  // Signed
  assertEquals(reader.getInt8(), 127);
  assertEquals(reader.getInt16(), 32767);
  assertEquals(reader.getInt32(), 0x77abcdef);
  assertEquals(reader.getInt64(), 0x77abcdef);
  assertEquals(reader.getInt64(), Number.MAX_SAFE_INTEGER);
  assertEquals(reader.getInt8(), -128);
  assertEquals(reader.getInt16(), -32768);
  assertEquals(reader.getInt32(), -2147483648);
  assertEquals(reader.getInt64(), -2147483648);
  assertEquals(reader.getInt64(), Number.MIN_SAFE_INTEGER);

  // BigInt / BigUint
  assertEquals(reader.getBigUint64(), 2n ** 64n - 1n);
  assertEquals(reader.getBigInt64(), 2n ** 62n);
  assertEquals(reader.getBigInt64(), -(2n ** 62n));

  // Safe integers return numbers; values outside safe range return BigInt
  assertEquals(reader.getBigUintOrUint64(), 2n ** 64n - 1n);
  assertEquals(reader.getBigUintOrUint64(), 2 ** 52);
  assertEquals(reader.getBigUintOrUint64(), 2 ** 53 - 1);
  assertEquals(reader.getBigIntOrInt64(), 2n ** 63n - 1n);
  assertEquals(reader.getBigIntOrInt64(), 2 ** 52);
  assertEquals(reader.getBigIntOrInt64(), -(2n ** 62n));
  assertEquals(reader.getBigIntOrInt64(), -(2 ** 52));

  // Float
  assertEquals(Math.abs(reader.getFloat32() - 1.2345) < 1e-6, true);
  assertEquals(Math.abs(reader.getFloat64() + 9.87654321) < 1e-10, true);
  assertEquals(reader.hasMoreData, false);
});

test("delay: resolves for 0, negative, and -Infinity ms", async () => {
  await delay(0);
  await delay(-10);
  await delay(-Infinity);
});

test("delay: rejects on NaN", async () => {
  await assertRejects(() => delay(Number.NaN), RangeError, "NaN");
});

test("delay: waits indefinitely on Infinity until aborted", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    let settled = false;
    const promise = delay(Infinity, { signal: controller.signal }).then(
      () => {
        settled = true;
      },
      (err: unknown) => {
        settled = true;
        throw err;
      },
    );
    await vi.advanceTimersByTimeAsync(0x7fff_ffff * 2);
    assertEquals(settled, false);
    const reason = new Error("stop infinite wait");
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
  } finally {
    vi.useRealTimers();
  }
});

test("delay: chunks timers larger than 32-bit signed max without overflowing", async () => {
  vi.useFakeTimers();
  try {
    const total = 0x7fff_ffff + 1000;
    let resolved = false;
    const promise = delay(total).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    assertEquals(resolved, false);
    await vi.advanceTimersByTimeAsync(0x7fff_ffff - 1000);
    assertEquals(resolved, false);
    await vi.advanceTimersByTimeAsync(1000);
    await promise;
    assertEquals(resolved, true);
  } finally {
    vi.useRealTimers();
  }
});

test("delay: aborts cleanly mid-chunk for large delays", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const promise = delay(0x7fff_ffff * 2 + 500, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0x7fff_ffff + 100);
    const custom = new Error("cancelled mid-chunk");
    controller.abort(custom);
    await expect(promise).rejects.toBe(custom);
    assertEquals(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("delay, deadline, and abortable preserve null abort reason", async () => {
  const preAborted = new AbortController();
  preAborted.abort(null);

  await expect(
    delay(100, { signal: preAborted.signal }),
  ).rejects.toHaveProperty("cause", null);
  await expect(
    deadline(new Promise(() => undefined), 100, { signal: preAborted.signal }),
  ).rejects.toHaveProperty("cause", null);
  await expect(
    abortable(new Promise(() => undefined), preAborted.signal),
  ).rejects.toHaveProperty("cause", null);

  const live = new AbortController();
  const pendingDelay = delay(1000, { signal: live.signal });
  const pendingDeadline = deadline(new Promise(() => undefined), 1000, {
    signal: live.signal,
  });
  const pendingAbortable = abortable(new Promise(() => undefined), live.signal);
  live.abort(null);

  await expect(pendingDelay).rejects.toHaveProperty("cause", null);
  await expect(pendingDeadline).rejects.toHaveProperty("cause", null);
  await expect(pendingAbortable).rejects.toHaveProperty("cause", null);
});

test("DataReader: accepts SharedArrayBuffer and decodes UTF-8 strings safely", () => {
  const encoded = new TextEncoder().encode("Hello, 世界!");
  const sab = new SharedArrayBuffer(encoded.byteLength + 4);
  const view = new Uint8Array(sab);
  view.set(encoded, 2);

  const reader = new DataReader(sab, 2, encoded.byteLength);
  assertEquals(reader.getUTF8String(encoded.byteLength), "Hello, 世界!");
  assertEquals(reader.hasMoreData, false);
});

test("DataReader: accepts ArrayBufferView and cross-realm ArrayBuffer", () => {
  const int16 = new Int16Array([0x0102, 0x0304]);
  const viewReader = new DataReader(int16);
  assertEquals(viewReader.byteLength, 4);

  const dv = new DataView(int16.buffer, 2, 2);
  const dvReader = new DataReader(dv);
  assertEquals(dvReader.byteLength, 2);

  const foreignBuf = vm.runInNewContext(
    "(() => { const b = new ArrayBuffer(4); new Uint8Array(b).set([0xde, 0xad, 0xbe, 0xef]); return b; })()",
  ) as ArrayBuffer;
  assertEquals(foreignBuf instanceof ArrayBuffer, false);
  assertEquals(
    Array.from(intoUint8Array(foreignBuf)),
    [0xde, 0xad, 0xbe, 0xef],
  );

  const foreignReader = new DataReader(foreignBuf);
  assertEquals(foreignReader.getUint32(), 0xdeadbeef);

  // Spoofed Symbol.toStringTag must not fool DataReader or intoUint8Array
  const spoofed = { [Symbol.toStringTag]: "ArrayBuffer", byteLength: 4 };
  assertThrows(
    () => new DataReader(spoofed as unknown as ArrayBuffer),
    TypeError,
  );
});

test("DataWriter: constructor rejects invalid bufferSize and accepts 0", () => {
  assertThrows(() => new DataWriter({ bufferSize: -1 }), RangeError);
  assertThrows(() => new DataWriter({ bufferSize: Number.NaN }), RangeError);
  assertThrows(() => new DataWriter({ bufferSize: Infinity }), RangeError);
  assertThrows(() => new DataWriter({ bufferSize: 1.5 }), RangeError);

  const zeroWriter = new DataWriter({
    bufferSize: 0,
    automaticallyExtendBuffer: true,
  });
  zeroWriter.addUint32(0x12345678);
  assertEquals(
    Array.from(zeroWriter.getBufferView()),
    [0x12, 0x34, 0x56, 0x78],
  );
});

test("DataWriter: addUint64 and addInt64 fail atomically without partial writes", () => {
  const writerU = new DataWriter({
    bufferSize: 6,
    automaticallyExtendBuffer: false,
  });
  writerU.addUint16(0xaabb);
  assertThrows(() => {
    writerU.addUint64(0x112233445566);
  }, RangeError);
  assertEquals(writerU.pos, 2);
  // Backing buffer bytes beyond pos must not have been overwritten.
  const fullU = new Uint8Array(writerU.getBufferView().buffer);
  assertEquals(Array.from(fullU), [0xaa, 0xbb, 0, 0, 0, 0]);

  const writerI = new DataWriter({
    bufferSize: 6,
    automaticallyExtendBuffer: false,
  });
  writerI.addUint16(0xccdd);
  assertThrows(() => {
    writerI.addInt64(-0x112233445566);
  }, RangeError);
  assertEquals(writerI.pos, 2);
  const fullI = new Uint8Array(writerI.getBufferView().buffer);
  assertEquals(Array.from(fullI), [0xcc, 0xdd, 0, 0, 0, 0]);
});

test("DataWriter: getBufferView and getCopy interpret negative indices relative to pos", () => {
  const writer = new DataWriter({ bufferSize: 100 });
  writer.addArray([10, 20, 30, 40, 50]);

  assertEquals(Array.from(writer.getBufferView(-2)), [40, 50]);
  assertEquals(Array.from(writer.getBufferView(0, -1)), [10, 20, 30, 40]);
  assertEquals(Array.from(writer.getBufferView(1, -1)), [20, 30, 40]);
  assertEquals(Array.from(writer.getBufferView(0, 99)), [10, 20, 30, 40, 50]);

  assertEquals(Array.from(writer.getCopy(-2)), [40, 50]);
  assertEquals(Array.from(writer.getCopy(0, -1)), [10, 20, 30, 40]);
  assertEquals(Array.from(writer.getCopy(1, -1)), [20, 30, 40]);
  assertEquals(Array.from(writer.getCopy(0, 99)), [10, 20, 30, 40, 50]);

  // Verify getCopy returns an independent copy while getBufferView shares memory.
  const copy = writer.getCopy(-2);
  copy[0] = 99;
  assertEquals(Array.from(writer.getBufferView(-2)), [40, 50]);
});

test("DataWriter: resize allocates max(2*cap, requiredSize) and copies only written bytes", () => {
  const writer = new DataWriter({
    bufferSize: 4,
    automaticallyExtendBuffer: true,
  });
  writer.addArray([1, 2, 3, 4]);
  writer.reset();
  writer.addArray([10, 20]);
  // Grow to fit 20 bytes total (pos=2 + 18 = 20 > 2*4=8 => capacity becomes 20).
  writer.addArray(new Uint8Array(18).fill(7));
  const view = writer.getBufferView();
  assertEquals(view.length, 20);
  assertEquals(view.buffer.byteLength, 20);
  assertEquals(view[0], 10);
  assertEquals(view[1], 20);
  assertEquals(view[2], 7);
});

test("deadline: clears timer on early settle and handles Infinity/non-positive ms", async () => {
  vi.useFakeTimers();
  try {
    const val = await deadline(Promise.resolve(42), 5000);
    assertEquals(val, 42);
    assertEquals(vi.getTimerCount(), 0);

    await assertRejects(
      () => deadline(new Promise(() => undefined), 0),
      DOMException,
      "Deadline exceeded",
    );
    await assertRejects(
      () => deadline(new Promise(() => undefined), Number.NaN),
      RangeError,
      "NaN",
    );

    const infVal = await deadline(Promise.resolve("ok"), Infinity);
    assertEquals(infVal, "ok");
    assertEquals(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("DataReader: getUTF8String(0) returns empty string without advancing pos", () => {
  const reader = new DataReader(new Uint8Array([0x61, 0x62]));
  assertEquals(reader.getUTF8String(0), "");
  assertEquals(reader.pos, 0);
  assertEquals(reader.getUTF8String(2), "ab");
  assertEquals(reader.getUTF8String(0), "");
  assertEquals(reader.pos, 2);
});

test("DataReader: getUTF8String ASCII strings across boundary lengths", () => {
  const decoderSpy = vi.spyOn(DataReader.textDecoder, "decode");
  try {
    for (const len of [
      0, 1, 3, 4, 7, 8, 12, 15, 16, 32, 47, 48, 49, 64, 65, 128,
    ]) {
      let expected = "";
      const bytes = new Uint8Array(len + 4);
      for (let i = 0; i < len; i++) {
        const code = (i * 13) & 0x7f; // includes 0x00 (NUL) and 0x7f (DEL)
        bytes[i + 2] = code;
        expected += String.fromCharCode(code);
      }
      const reader = new DataReader(bytes, 2, len);
      decoderSpy.mockClear();
      assertEquals(reader.getUTF8String(len), expected);
      assertEquals(reader.pos, len);
      if (len === 0) {
        expect(decoderSpy).not.toHaveBeenCalled();
      } else {
        expect(decoderSpy).toHaveBeenCalledTimes(1);
      }
    }
  } finally {
    decoderSpy.mockRestore();
  }
});

test("DataReader: getUTF8String non-ASCII, BOM preservation, and fatal invalid UTF-8", () => {
  const encoder = new TextEncoder();

  // Non-ASCII at start, middle, and end across short and long strings
  for (const text of [
    "é",
    "éabcdefg",
    "abcdéfgh",
    "0123456789abcdef🚀",
    "\ufeffhello",
    "a".repeat(45) + "é",
    "a".repeat(63) + "é",
  ]) {
    const encoded = encoder.encode(text);
    const reader = new DataReader(encoded);
    assertEquals(reader.getUTF8String(encoded.byteLength), text);
    assertEquals(reader.hasMoreData, false);
  }

  // Invalid UTF-8 throws and rewinds pos for both short and long strings
  const invalidShort = new Uint8Array([0x61, 0x62, 0x80, 0x63]); // lone continuation byte
  const shortReader = new DataReader(invalidShort);
  assertEquals(shortReader.getUint8(), 0x61);
  assertThrows(() => shortReader.getUTF8String(3), TypeError);
  assertEquals(shortReader.pos, 1);

  const invalidInChunk8 = new Uint8Array([
    0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0xff,
  ]);
  const chunk8Reader = new DataReader(invalidInChunk8);
  assertThrows(() => chunk8Reader.getUTF8String(8), TypeError);
  assertEquals(chunk8Reader.pos, 0);

  const invalidLong = new Uint8Array(80).fill(0x41);
  invalidLong[79] = 0xc0;
  const longReader = new DataReader(invalidLong);
  assertThrows(() => longReader.getUTF8String(80), TypeError);
  assertEquals(longReader.pos, 0);

  // Invalid byteLength arguments throw RangeError
  assertThrows(() => shortReader.getUTF8String(-1), RangeError);
  assertThrows(() => shortReader.getUTF8String(1.5), RangeError);
});

test("DataReader: lazy DataView avoids allocation for integer/string reads", () => {
  const originalDataView = globalThis.DataView;
  let allocations = 0;
  const TrackingDataView = new Proxy(originalDataView, {
    construct(target, argArray, newTarget) {
      allocations += 1;
      return Reflect.construct(target, argArray, newTarget) as DataView;
    },
  });
  globalThis.DataView = TrackingDataView;
  try {
    const buf = new Uint8Array(32);
    const dv = new originalDataView(buf.buffer);
    dv.setUint8(0, 0xab);
    dv.setInt8(1, -42);
    dv.setUint16(2, 0x1234, false);
    dv.setInt16(4, -1234, false);
    dv.setUint32(6, 0xdeadbeef, false);
    dv.setInt32(10, -100_000, false);
    dv.setUint32(14, 0x001fffff, false);
    dv.setUint32(18, 0xffffffff, false);
    buf.set([0x68, 0x69], 22);
    dv.setFloat64(24, 3.14159, false);

    const reader = new DataReader(buf);
    assertEquals(reader.getUint8(), 0xab);
    assertEquals(reader.getInt8(), -42);
    assertEquals(reader.getUint16(), 0x1234);
    assertEquals(reader.getInt16(), -1234);
    assertEquals(reader.getUint32(), 0xdeadbeef);
    assertEquals(reader.getInt32(), -100_000);
    assertEquals(reader.getBigUintOrUint64(), Number.MAX_SAFE_INTEGER);
    assertEquals(reader.getUTF8String(2), "hi");
    assertEquals(allocations, 0);

    // Float read lazily allocates DataView once
    assertEquals(reader.getFloat64(), 3.14159);
    assertEquals(allocations, 1);

    // Sub-reader inherits parent's already-allocated DataView without reallocating
    reader.pos = 24;
    const sub = reader.getDataReader(8);
    assertEquals(sub.getFloat64(), 3.14159);
    assertEquals(allocations, 1);
  } finally {
    globalThis.DataView = originalDataView;
  }
});

test("DataWriter: resize uses ArrayBuffer.prototype.transfer() and handles fallback and self-append", () => {
  const writer = new DataWriter({
    bufferSize: 4,
    automaticallyExtendBuffer: true,
  });
  writer.addUint32(0x11223344);
  const initialBuffer = writer.getBufferView().buffer as ArrayBuffer;
  assertEquals(initialBuffer.detached, false);

  // Trigger resize: transfer() detaches old buffer and preserves bytes
  writer.addUint32(0x55667788);
  assertEquals(initialBuffer.detached, true);
  assertEquals(
    Array.from(writer.getBufferView()),
    [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88],
  );

  // Self-append across resize must not fail or read from detached buffer
  writer.addArray(writer.getBufferView());
  assertEquals(
    Array.from(writer.getBufferView()),
    [
      0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x11, 0x22, 0x33, 0x44,
      0x55, 0x66, 0x77, 0x88,
    ],
  );

  // Fallback path when transfer() is unavailable
  const fallbackWriter = new DataWriter({
    bufferSize: 4,
    automaticallyExtendBuffer: true,
  });
  fallbackWriter.addUint32(0xaabbccdd);
  const oldBuf = fallbackWriter.getBufferView().buffer as ArrayBuffer;
  Object.defineProperty(oldBuf, "transfer", {
    value: undefined,
    configurable: true,
  });
  fallbackWriter.addUint32(0x01020304);
  assertEquals(oldBuf.detached, false);
  assertEquals(
    Array.from(fallbackWriter.getBufferView()),
    [0xaa, 0xbb, 0xcc, 0xdd, 0x01, 0x02, 0x03, 0x04],
  );
});
