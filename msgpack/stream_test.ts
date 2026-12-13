import { expect, test, vi } from "vitest";
import { DataReader, IncompleteDataError } from "../helper/mod.ts";
import { assertEquals } from "../test_util.ts";
import { DeserializerStream, serialize, Serializer } from "./mod.ts";

test("DeserializerStream - simple messages", async () => {
  const expected = ["hello", 42, { a: 1 }];
  const stream = new ReadableStream({
    start(controller) {
      for (const v of expected) {
        controller.enqueue(serialize(v));
      }
      controller.close();
    },
  });

  const results = await Array.fromAsync(
    stream.pipeThrough(new DeserializerStream()),
  );

  assertEquals(results, expected);
});

test("DeserializerStream - fragmented messages", async () => {
  const msg1 = serialize("hello world");
  const msg2 = serialize({ foo: "bar", count: 123 });

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(msg1.subarray(0, 5));
      controller.enqueue(msg1.subarray(5));
      controller.enqueue(msg2.subarray(0, 2));
      controller.enqueue(msg2.subarray(2, 8));
      controller.enqueue(msg2.subarray(8));
      controller.close();
    },
  });

  const results = await Array.fromAsync(
    stream.pipeThrough(new DeserializerStream()),
  );

  assertEquals(results, ["hello world", { foo: "bar", count: 123 }]);
});

test("DeserializerStream - multiple messages in one chunk", async () => {
  const expected = [1, 2, 3];
  const serializer = new Serializer();
  for (const v of expected) {
    serializer.addInt(v);
  }

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(serializer.getBufferView());
      controller.close();
    },
  });

  const results = await Array.fromAsync(
    stream.pipeThrough(new DeserializerStream()),
  );

  assertEquals(results, expected);
});

test("DeserializerStream - large messages", async () => {
  const largeData = new Uint8Array(1024 * 1024).fill(0x42);
  const msg = serialize(largeData);

  // Chunk it into 16KB chunks
  const chunkSize = 16 * 1024;
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < msg.length; i += chunkSize) {
        controller.enqueue(msg.subarray(i, i + chunkSize));
      }
      controller.close();
    },
  });

  const results = await Array.fromAsync(
    stream.pipeThrough(new DeserializerStream()),
  );

  assertEquals(results.length, 1);
  assertEquals(results[0], largeData);
});

test("DeserializerStream calls the extension only once across fragments", async () => {
  let calls = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(0x92, 0xd4, 1, 42));
      controller.enqueue(Uint8Array.of(0x02));
      controller.close();
    },
  });
  const results = await Array.fromAsync(
    stream.pipeThrough(
      new DeserializerStream((_type, data) => {
        calls++;
        return data.getUint8();
      }),
    ),
  );
  assertEquals(calls, 1);
  assertEquals(results, [[42, 2]]);
});

test("DeserializerStream reports an extension failure without retrying the handler", async () => {
  const error = new IncompleteDataError("Extension payload is invalid");
  let calls = 0;
  const input = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(0xd4, 1, 42));
      controller.enqueue(Uint8Array.of(7));
      controller.close();
    },
  });
  const result = Array.fromAsync(
    input.pipeThrough(
      new DeserializerStream(() => {
        calls++;
        throw error;
      }),
    ),
  );
  await expect(result).rejects.toBe(error);
  assertEquals(calls, 1);
});

test("DeserializerStream decodes a fragmented array once", async () => {
  const value = Array.from({ length: 256 }, () => "abc");
  const encoded = serialize(value);
  const reads = vi.spyOn(DataReader.prototype, "getUint8");
  try {
    const input = new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < encoded.length; offset += 7) {
          controller.enqueue(encoded.subarray(offset, offset + 7));
        }
        controller.enqueue(Uint8Array.of(7));
        controller.close();
      },
    });
    assertEquals(
      await Array.fromAsync(input.pipeThrough(new DeserializerStream())),
      [value, 7],
    );
    expect(reads.mock.calls.length).toBeLessThanOrEqual(value.length + 3);
  } finally {
    reads.mockRestore();
  }
});

test("DeserializerStream immediately rejects oversized declared lengths", async () => {
  // Each case sends ONLY a tiny header chunk (< maxMessageSize) declaring a
  // payload or container that cannot possibly fit within maxMessageSize.
  const headers: [string, Uint8Array][] = [
    ["bin_32", Uint8Array.of(0xc6, 0x00, 0x10, 0x00, 0x00)],
    ["str_32", Uint8Array.of(0xdb, 0x00, 0x10, 0x00, 0x00)],
    ["ext_32", Uint8Array.of(0xc9, 0x00, 0x00, 0x00, 0x40)],
    ["array_32", Uint8Array.of(0xdd, 0x00, 0x00, 0x00, 0x40)],
    ["map_32", Uint8Array.of(0xdf, 0x00, 0x00, 0x00, 0x20)],
    // fixarray(2) where first element is str_8(61) -> needs at least 1 + 2 + 61 + 1 = 65 bytes
    ["nested str_8 in fixarray", Uint8Array.of(0x92, 0xd9, 61)],
  ];

  for (const [label, header] of headers) {
    const stream = new DeserializerStream(undefined, { maxMessageSize: 64 });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const readPromise = reader.read().catch((err: unknown) => err);
    const writePromise = writer.write(header).catch((err: unknown) => err);
    const [readErr, writeErr] = await Promise.all([readPromise, writePromise]);
    expect(readErr, `${label} should reject on header alone`).toBeInstanceOf(
      Error,
    );
    expect((readErr as Error).message).toContain(
      "exceeds the configured maximum of 64 bytes",
    );
    expect(writeErr).toBeInstanceOf(Error);
  }
});

test("DeserializerStream accepts exact maxMessageSize and rejects maxMessageSize + 1", async () => {
  // fixstr(4) = 5 bytes total
  const exact = serialize("abcd");
  assertEquals(exact.byteLength, 5);
  const okStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(exact.subarray(0, 2));
      controller.enqueue(exact.subarray(2));
      controller.close();
    },
  });
  assertEquals(
    await Array.fromAsync(
      okStream.pipeThrough(
        new DeserializerStream(undefined, { maxMessageSize: 5 }),
      ),
    ),
    ["abcd"],
  );

  // fixstr(5) = 6 bytes total -> rejected with maxMessageSize: 5
  const tooBig = serialize("abcde");
  const badStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(tooBig.subarray(0, 1));
      controller.close();
    },
  });
  await expect(
    Array.fromAsync(
      badStream.pipeThrough(
        new DeserializerStream(undefined, { maxMessageSize: 5 }),
      ),
    ),
  ).rejects.toThrow("exceeds the configured maximum of 5 bytes");
});

test("DeserializerStream does not over-retain partial buffer on fragmented messages", async () => {
  const payload = new Uint8Array(1024).fill(0x5a);
  const encoded = serialize(payload);
  // Feed in 300-byte chunks so exponential growth allocates more than encoded.byteLength
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < encoded.length; i += 300) {
        controller.enqueue(encoded.subarray(i, i + 300));
      }
      controller.close();
    },
  });
  const results = await Array.fromAsync(
    input.pipeThrough(new DeserializerStream()),
  );
  assertEquals(results.length, 1);
  const decoded = results[0] as Uint8Array;
  assertEquals(decoded, payload);
  assertEquals(decoded.buffer.byteLength, encoded.byteLength);
});

test("DeserializerStream respects mapMode on direct and fragmented messages", async () => {
  const numericMap = serialize(
    new Map<number, string>([
      [0, "zero"],
      [1, "one"],
    ]),
  );
  const nonPrimitiveMap = serialize(
    new Map<boolean | number, string>([
      [true, "yes"],
      [1, "one"],
    ]),
  );

  // Default ("object"): numeric keys decode to plain object on both paths
  const defaultStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(numericMap);
      controller.enqueue(numericMap.subarray(0, 2));
      controller.enqueue(numericMap.subarray(2));
      controller.close();
    },
  });
  const defaultResults = await Array.fromAsync(
    defaultStream.pipeThrough(new DeserializerStream()),
  );
  assertEquals(defaultResults, [
    { 0: "zero", 1: "one" },
    { 0: "zero", 1: "one" },
  ]);

  // "map": forces Map on both direct and fragmented messages
  const mapStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(numericMap);
      controller.enqueue(numericMap.subarray(0, 2));
      controller.enqueue(numericMap.subarray(2));
      controller.close();
    },
  });
  const mapResults = await Array.fromAsync(
    mapStream.pipeThrough(
      new DeserializerStream(undefined, { mapMode: "map" }),
    ),
  );
  assertEquals(mapResults, [
    new Map([
      [0, "zero"],
      [1, "one"],
    ]),
    new Map([
      [0, "zero"],
      [1, "one"],
    ]),
  ]);

  // "auto": falls back to Map for non-string/number keys
  const autoStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(numericMap);
      controller.enqueue(nonPrimitiveMap.subarray(0, 2));
      controller.enqueue(nonPrimitiveMap.subarray(2));
      controller.close();
    },
  });
  const autoResults = await Array.fromAsync(
    autoStream.pipeThrough(
      new DeserializerStream(undefined, { mapMode: "auto" }),
    ),
  );
  assertEquals(autoResults, [
    { 0: "zero", 1: "one" },
    new Map<boolean | number, string>([
      [true, "yes"],
      [1, "one"],
    ]),
  ]);
});
