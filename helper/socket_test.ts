/**
 * Tests for the Node.js socket transport wrappers.
 */
import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { expect, test, vi } from "vitest";
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../test_util.ts";
import { connectTcp, connectTls, connectUnix, wrapSocket } from "./socket.ts";

class FakeSocket extends EventEmitter {
  destroyed = false;
  closed = false;
  readableEnded = false;
  writableFinished = false;
  errored: Error | null = null;
  paused = false;
  pauseCalls = 0;
  resumeCalls = 0;
  noDelay = false;
  destroyCalls = 0;
  endCalls = 0;
  written: (Uint8Array | string)[] = [];
  onDestroy?: () => void;
  onEnd?: () => void;

  setNoDelay(enable = true): this {
    this.noDelay = enable;
    return this;
  }

  pause(): this {
    this.paused = true;
    this.pauseCalls += 1;
    return this;
  }

  resume(): this {
    this.paused = false;
    this.resumeCalls += 1;
    return this;
  }

  write(
    chunk: Uint8Array | string,
    cb?: (err?: Error | null) => void,
  ): boolean {
    this.written.push(chunk);
    cb?.(null);
    return true;
  }

  end(): this {
    this.endCalls += 1;
    this.onEnd?.();
    return this;
  }

  destroy(err?: Error): this {
    this.destroyCalls += 1;
    this.destroyed = true;
    if (err) this.errored = err;
    this.onDestroy?.();
    return this;
  }

  asSocket(): net.Socket {
    return this as unknown as net.Socket;
  }

  asTlsSocket(): tls.TLSSocket {
    return this as unknown as tls.TLSSocket;
  }
}

test("connectTcp: connection refused rejects", async () => {
  const err = await connectTcp("127.0.0.1", 1).catch((e: unknown) => e);
  assertStringIncludes(String(err), "ECONNREFUSED");
});

test("connectTcp: round-trips data through an echo server", async () => {
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  const { readable, writable } = await connectTcp("127.0.0.1", port);
  const writer = writable.getWriter();
  await writer.write(new TextEncoder().encode("ping"));

  const reader = readable.getReader();
  const { value, done } = await reader.read();
  assertStringIncludes(new TextDecoder().decode(value), "ping");
  assertStringIncludes(String(done), "false");

  writer.releaseLock();
  reader.releaseLock();
  await readable.cancel();
  await new Promise<void>((resolve, reject) => {
    server.close((e) => {
      if (e) reject(e instanceof Error ? e : new Error(String(e)));
      else resolve();
    });
  });
});

test("connectTls: connection refused rejects", async () => {
  const err = await connectTls("127.0.0.1", 1).catch((e: unknown) => e);
  assertStringIncludes(String(err), "ECONNREFUSED");
});

test("connectTls: sets SNI servername for hostnames and omits it for IP literals", async () => {
  const seenOptions: tls.ConnectionOptions[] = [];
  const spy = vi.spyOn(tls, "connect").mockImplementation(((
    options: tls.ConnectionOptions,
  ) => {
    seenOptions.push(options);
    const fake = new FakeSocket();
    queueMicrotask(() => {
      fake.emit("secureConnect");
    });
    return fake.asTlsSocket();
  }) as unknown as typeof tls.connect);

  try {
    const connHost = await connectTls("broker.example.com", 8883);
    await connHost.readable.cancel();

    const connIpv4 = await connectTls("127.0.0.1", 8883);
    await connIpv4.readable.cancel();

    const connIpv6 = await connectTls("::1", 8883);
    await connIpv6.readable.cancel();

    assertEquals(seenOptions, [
      {
        host: "broker.example.com",
        port: 8883,
        servername: "broker.example.com",
      },
      { host: "127.0.0.1", port: 8883, servername: undefined },
      { host: "::1", port: 8883, servername: undefined },
    ]);
  } finally {
    spy.mockRestore();
  }
});

test("connectTcp/connectTls/connectUnix: pre-aborted signal rejects without creating a socket", async () => {
  const netSpy = vi.spyOn(net, "connect");
  const tlsSpy = vi.spyOn(tls, "connect");
  try {
    const controller = new AbortController();
    const reason = new DOMException("Pre-aborted", "TimeoutError");
    controller.abort(reason);

    await expect(connectTcp("127.0.0.1", 1883, controller.signal)).rejects.toBe(
      reason,
    );
    await expect(
      connectTls("broker.example.com", 8883, controller.signal),
    ).rejects.toBe(reason);
    await expect(
      connectUnix("/tmp/nonexistent.sock", controller.signal),
    ).rejects.toBe(reason);

    assertEquals(netSpy.mock.calls.length, 0);
    assertEquals(tlsSpy.mock.calls.length, 0);
  } finally {
    netSpy.mockRestore();
    tlsSpy.mockRestore();
  }
});

test("waitForConnection: aborting does not crash on nextTick-queued socket error", async () => {
  const fake = new FakeSocket();
  fake.onDestroy = () => {
    process.nextTick(() => {
      fake.emit("error", new Error("late destroy error"));
    });
  };
  let onSocketCreated = () => {
    // replaced below
  };
  const socketCreated = new Promise<void>((resolve) => {
    onSocketCreated = resolve;
  });
  const netSpy = vi.spyOn(net, "connect").mockImplementation(() => {
    onSocketCreated();
    return fake.asSocket();
  });

  try {
    const controller = new AbortController();
    const promise = connectTcp("127.0.0.1", 1883, controller.signal);
    await socketCreated;
    const abortErr = new Error("abort connect");
    controller.abort(abortErr);
    await expect(promise).rejects.toBe(abortErr);
    // Let the nextTick error fire and confirm it was swallowed cleanly.
    await new Promise<void>((resolve) => {
      process.nextTick(resolve);
    });
    assertEquals(fake.destroyCalls, 1);
  } finally {
    netSpy.mockRestore();
  }
});

test("wrapSocket: idle socket error immediately errors writable and cleans up all listeners", async () => {
  const fake = new FakeSocket();
  const { readable, writable } = wrapSocket(fake.asSocket());
  const reader = readable.getReader();
  const writer = writable.getWriter();

  const boom = new Error("ECONNRESET");
  fake.emit("error", boom);

  await expect(writer.closed).rejects.toBe(boom);
  await expect(reader.read()).rejects.toBe(boom);
  assertEquals(fake.listenerCount("data"), 0);
  assertEquals(fake.listenerCount("end"), 0);
  assertEquals(fake.listenerCount("close"), 0);
  assertEquals(fake.listenerCount("error"), 0);
});

test("wrapSocket: idle socket close immediately errors writable and cleans up all listeners", async () => {
  const fake = new FakeSocket();
  const { readable, writable } = wrapSocket(fake.asSocket());
  const reader = readable.getReader();
  const writer = writable.getWriter();

  fake.closed = true;
  fake.emit("close");

  await assertRejects(() => writer.closed, Error, "closed");
  assertEquals((await reader.read()).done, true);
  assertEquals(fake.listenerCount("data"), 0);
  assertEquals(fake.listenerCount("end"), 0);
  assertEquals(fake.listenerCount("close"), 0);
  assertEquals(fake.listenerCount("error"), 0);
});

test("wrapSocket: writable.close() rejects when close fires without finish", async () => {
  const fake = new FakeSocket();
  fake.onEnd = () => {
    queueMicrotask(() => {
      fake.closed = true;
      fake.emit("close");
    });
  };
  const { writable } = wrapSocket(fake.asSocket());
  await assertRejects(() => writable.close(), Error, "closed before finishing");
});

test("wrapSocket: writable.close() resolves on finish and removes idle writable listeners", async () => {
  const fake = new FakeSocket();
  fake.onEnd = () => {
    queueMicrotask(() => {
      fake.writableFinished = true;
      fake.emit("finish");
    });
  };
  const { readable, writable } = wrapSocket(fake.asSocket());
  await writable.close();
  assertEquals(fake.endCalls, 1);
  // Only readable's listeners remain until readable ends.
  assertEquals(fake.listenerCount("error"), 1);
  assertEquals(fake.listenerCount("close"), 1);

  fake.emit("end");
  assertEquals((await readable.getReader().read()).done, true);
  assertEquals(fake.listenerCount("data"), 0);
  assertEquals(fake.listenerCount("end"), 0);
  assertEquals(fake.listenerCount("close"), 0);
  assertEquals(fake.listenerCount("error"), 0);
});

test("wrapSocket: readable.start() closes immediately when readableEnded && !destroyed", async () => {
  const fake = new FakeSocket();
  fake.readableEnded = true;
  fake.onEnd = () => {
    fake.writableFinished = true;
    fake.emit("finish");
  };
  const { readable, writable } = wrapSocket(fake.asSocket());

  const { done } = await readable.getReader().read();
  assertEquals(done, true);
  assertEquals(fake.listenerCount("data"), 0);
  assertEquals(fake.listenerCount("end"), 0);

  // Writable side remains open and usable.
  const writer = writable.getWriter();
  await writer.write(new Uint8Array([1, 2, 3]));
  assertEquals(fake.written.length, 1);
  await writer.close();
});

test("wrapSocket: readable.cancel() removes listeners and absorbs queued destroy error", async () => {
  const fake = new FakeSocket();
  fake.onDestroy = () => {
    process.nextTick(() => {
      fake.emit("error", new Error("post-cancel error"));
      fake.closed = true;
      fake.emit("close");
    });
  };
  const { readable, writable } = wrapSocket(fake.asSocket());
  const writer = writable.getWriter();
  void writer.closed.catch(() => undefined);

  await readable.cancel();
  assertEquals(fake.listenerCount("data"), 0);
  assertEquals(fake.listenerCount("end"), 0);
  assertEquals(fake.destroyCalls, 1);

  await new Promise<void>((resolve) => {
    process.nextTick(resolve);
  });
  assertEquals(fake.listenerCount("error"), 0);
  assertEquals(fake.listenerCount("close"), 0);
});

test("wrapSocket: readable applies byte-length backpressure at 128 KiB highWaterMark", async () => {
  const fake = new FakeSocket();
  const { readable } = wrapSocket(fake.asSocket());

  // Small chunks below 128 KiB must not pause the socket
  fake.emit("data", new Uint8Array(1024));
  fake.emit("data", new Uint8Array(64 * 1024));
  assertEquals(fake.paused, false);
  assertEquals(fake.pauseCalls, 0);

  // Exceeding 128 KiB total queued bytes pauses the socket
  fake.emit("data", new Uint8Array(64 * 1024));
  assertEquals(fake.paused, true);
  assertEquals(fake.pauseCalls, 1);

  // Reading drains below 128 KiB and resumes the socket
  const reader = readable.getReader();
  const c1 = await reader.read();
  assertEquals(c1.value?.byteLength, 1024);
  // Still 128 KiB queued (desiredSize === 0), so socket remains paused
  assertEquals(fake.paused, true);

  const c2 = await reader.read();
  assertEquals(c2.value?.byteLength, 64 * 1024);
  // Now 64 KiB queued (< 128 KiB), so pull() resumes the socket
  assertEquals(fake.paused, false);

  const c3 = await reader.read();
  assertEquals(c3.value?.byteLength, 64 * 1024);
  await reader.cancel();
});

test("wrapSocket: already-destroyed socket absorbs queued error and closes/errors cleanly", async () => {
  const fake = new FakeSocket();
  const destroyErr = new Error("already destroyed");
  fake.destroyed = true;
  fake.errored = destroyErr;
  process.nextTick(() => {
    fake.emit("error", destroyErr);
    fake.closed = true;
    fake.emit("close");
  });

  const { readable, writable } = wrapSocket(fake.asSocket());
  await expect(readable.getReader().read()).rejects.toBe(destroyErr);
  await expect(writable.getWriter().closed).rejects.toBe(destroyErr);

  await new Promise<void>((resolve) => {
    process.nextTick(resolve);
  });
  assertEquals(fake.listenerCount("error"), 0);
  assertEquals(fake.listenerCount("close"), 0);
});

test("wrapSocket: readable applies byte-length backpressure at 128 KiB highWaterMark", async () => {
  const fake = new FakeSocket();
  const { readable } = wrapSocket(fake.asSocket());

  // Small chunks below 128 KiB must not pause the socket
  fake.emit("data", new Uint8Array(1024));
  fake.emit("data", new Uint8Array(64 * 1024));
  assertEquals(fake.paused, false);
  assertEquals(fake.pauseCalls, 0);

  // Exceeding 128 KiB total queued bytes pauses the socket
  fake.emit("data", new Uint8Array(64 * 1024));
  assertEquals(fake.paused, true);
  assertEquals(fake.pauseCalls, 1);

  // Reading drains below 128 KiB and resumes the socket
  const reader = readable.getReader();
  const c1 = await reader.read();
  assertEquals(c1.value?.byteLength, 1024);
  // Still 128 KiB queued (desiredSize === 0), so socket remains paused
  assertEquals(fake.paused, true);

  const c2 = await reader.read();
  assertEquals(c2.value?.byteLength, 64 * 1024);
  // Now 64 KiB queued (< 128 KiB), so pull() resumes the socket
  assertEquals(fake.paused, false);

  const c3 = await reader.read();
  assertEquals(c3.value?.byteLength, 64 * 1024);
  await reader.cancel();
});
