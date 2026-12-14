import { expect, test, vi } from "vitest";
import { DataReader, IncompleteDataError } from "../helper/mod.ts";
import { assertEquals } from "../test_util.ts";
import { DeserializerStream, serialize, Serializer } from "./mod.ts";

function streamFrom(chunks: Iterable<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function splitChunks(data: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += chunkSize) {
    chunks.push(data.subarray(i, i + chunkSize));
  }
  return chunks;
}

test("DeserializerStream - simple messages", async () => {
  const expected = ["hello", 42, { a: 1 }];
  const stream = streamFrom(expected.map((v) => serialize(v)));

  const results = await Array.fromAsync(
    stream.pipeThrough(new DeserializerStream()),
  );

  assertEquals(results, expected);
});

test("DeserializerStream - fragmented messages", async () => {
  const msg1 = serialize("hello world");
  const msg2 = serialize({ foo: "bar", count: 123 });
  const stream = streamFrom([
    msg1.subarray(0, 5),
    msg1.subarray(5),
    msg2.subarray(0, 2),
    msg2.subarray(2, 8),
    msg2.subarray(8),
  ]);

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
  const stream = streamFrom([serializer.getBufferView()]);

  const results = await Array.fromAsync(
    stream.pipeThrough(new DeserializerStream()),
  );

  assertEquals(results, expected);
});

test("DeserializerStream - multiple messages with trailing fragment and bounded chunks", async () => {
  const s = new Serializer();
  s.add("abcd"); // 5 bytes
  s.add("efgh"); // 5 bytes
  s.add("ijkl"); // 5 bytes
  const all = s.getCopy();

  // Chunk larger than maxMessageSize (bounded fast path) with split trailing message
  const boundedStream = streamFrom([all.subarray(0, 12), all.subarray(12)]);
  assertEquals(
    await Array.fromAsync(
      boundedStream.pipeThrough(
        new DeserializerStream(undefined, { maxMessageSize: 5 }),
      ),
    ),
    ["abcd", "efgh", "ijkl"],
  );

  // Unbounded fast path: two complete messages + partial third message in one chunk
  const unboundedStream = streamFrom([all.subarray(0, 12), all.subarray(12)]);
  assertEquals(
    await Array.fromAsync(
      unboundedStream.pipeThrough(new DeserializerStream()),
    ),
    ["abcd", "efgh", "ijkl"],
  );
});

test("DeserializerStream - large messages", async () => {
  const largeData = new Uint8Array(1024 * 1024).fill(0x42);
  const msg = serialize(largeData);

  // Chunk it into 16KB chunks
  const stream = streamFrom(splitChunks(msg, 16 * 1024));

  const results = await Array.fromAsync(
    stream.pipeThrough(new DeserializerStream()),
  );

  assertEquals(results.length, 1);
  assertEquals(results[0], largeData);
});

test("DeserializerStream calls the extension only once across fragments", async () => {
  let calls = 0;
  const stream = streamFrom([
    Uint8Array.of(0x92, 0xd4, 1, 42),
    Uint8Array.of(0x02),
  ]);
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
  const input = streamFrom([Uint8Array.of(0xd4, 1, 42), Uint8Array.of(7)]);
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
  const value = Array.from({ length: 256 }, () => "äbc");
  const encoded = serialize(value);
  const decodeSpy = vi.spyOn(DataReader.textDecoder, "decode");
  try {
    const input = streamFrom([...splitChunks(encoded, 7), Uint8Array.of(7)]);
    assertEquals(
      await Array.fromAsync(input.pipeThrough(new DeserializerStream())),
      [value, 7],
    );
    // Header lookahead skips speculative decode on the 7-byte first chunk, so
    // each string element is decoded exactly once when the full array arrives.
    expect(decodeSpy.mock.calls.length).toBe(value.length);
  } finally {
    decodeSpy.mockRestore();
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
  const okStream = streamFrom([exact.subarray(0, 2), exact.subarray(2)]);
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
  const badStream = streamFrom([tooBig.subarray(0, 1)]);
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
  const input = streamFrom(splitChunks(encoded, 300));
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
  const defaultStream = streamFrom([
    numericMap,
    numericMap.subarray(0, 2),
    numericMap.subarray(2),
  ]);
  const defaultResults = await Array.fromAsync(
    defaultStream.pipeThrough(new DeserializerStream()),
  );
  assertEquals(defaultResults, [
    { 0: "zero", 1: "one" },
    { 0: "zero", 1: "one" },
  ]);

  // "map": forces Map on both direct and fragmented messages
  const mapStream = streamFrom([
    numericMap,
    numericMap.subarray(0, 2),
    numericMap.subarray(2),
  ]);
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
  const autoStream = streamFrom([
    numericMap,
    nonPrimitiveMap.subarray(0, 2),
    nonPrimitiveMap.subarray(2),
  ]);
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

test("DeserializerStream - fragmented large bin_32 and str_32 with exact pre-allocation", async () => {
  // Large bin_32 (> 65535 bytes) split mid-header (2 bytes) + 13 KiB payload chunks
  const binPayload = new Uint8Array(90_000);
  for (let i = 0; i < binPayload.length; i++) binPayload[i] = i & 0xff;
  const encodedBin = serialize(binPayload);
  assertEquals(encodedBin[0], 0xc6); // bin_32
  const binChunks = [
    encodedBin.subarray(0, 2),
    ...splitChunks(encodedBin.subarray(2), 13_000),
  ];
  const binResults = await Array.fromAsync(
    streamFrom(binChunks).pipeThrough(new DeserializerStream()),
  );
  assertEquals(binResults.length, 1);
  const decodedBin = binResults[0] as Uint8Array;
  assertEquals(decodedBin, binPayload);
  assertEquals(decodedBin.buffer.byteLength, encodedBin.byteLength);

  // Large str_32 (> 65535 bytes, mixed ASCII + multi-byte UTF-8) split across chunks
  const strPayload = "hello-äöü-😀-".repeat(6000); // > 70 KiB UTF-8
  const encodedStr = serialize(strPayload);
  assertEquals(encodedStr[0], 0xdb); // str_32
  const strChunks = [
    encodedStr.subarray(0, 3),
    ...splitChunks(encodedStr.subarray(3), 11_111),
  ];
  const strResults = await Array.fromAsync(
    streamFrom(strChunks).pipeThrough(new DeserializerStream()),
  );
  assertEquals(strResults, [strPayload]);

  // Trailing bin_32 inside a map: exactSize still right-sizes the backing buffer
  const wrapped = { id: 42, data: binPayload };
  const encodedWrapped = serialize(wrapped);
  const wrappedChunks = splitChunks(encodedWrapped, 15_000);
  const wrappedResults = await Array.fromAsync(
    streamFrom(wrappedChunks).pipeThrough(new DeserializerStream()),
  );
  assertEquals(wrappedResults.length, 1);
  const decodedWrapped = wrappedResults[0] as { id: number; data: Uint8Array };
  assertEquals(decodedWrapped.id, 42);
  assertEquals(decodedWrapped.data, binPayload);
  assertEquals(
    decodedWrapped.data.buffer.byteLength,
    encodedWrapped.byteLength,
  );
});

test("DeserializerStream - byte-by-byte fragmented stream across all MessagePack types", async () => {
  const s = new Serializer();
  const expected: unknown[] = [
    42,
    -10,
    200,
    40_000,
    100_000,
    2n ** 60n,
    1.5,
    "short",
    "a".repeat(40),
    new Uint8Array([1, 2, 3, 4, 5]),
    new Date(1_700_000_000_000),
    new Date(1_700_000_000_123),
    [1, "two", { three: 3 }],
  ];
  for (const item of expected) {
    s.add(item);
  }
  const all = s.getCopy();
  const results = await Array.fromAsync(
    streamFrom(splitChunks(all, 1)).pipeThrough(new DeserializerStream()),
  );
  assertEquals(results, expected);
});
