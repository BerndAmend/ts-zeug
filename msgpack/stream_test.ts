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
