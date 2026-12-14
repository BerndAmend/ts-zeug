/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import { expect, test, vi } from "vitest";
import { assertEquals, assertRejects } from "../test_util.ts";
import {
  streamifyWebSocket,
  WebSocketSink,
  WebSocketSource,
} from "./websocket.ts";

class MockWebSocket extends EventTarget {
  readyState: number;
  bufferedAmount = 0;
  binaryType: BinaryType = "blob";
  sent: unknown[] = [];
  closeCalls: { code?: number; reason?: string }[] = [];
  onCloseCall?: (code?: number, reason?: string) => void;
  readonly #listeners = new Map<
    string,
    Set<EventListenerOrEventListenerObject>
  >();

  constructor(readyState: number = WebSocket.CONNECTING) {
    super();
    this.readyState = readyState;
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (listener === null) return;
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    const once = typeof options === "object" && options.once === true;
    if (once) {
      const wrapped: EventListener = (event) => {
        set.delete(listener);
        if (typeof listener === "function") listener(event);
        else listener.handleEvent(event);
      };
      // Store original listener reference for counting; also track removal.
      set.add(listener);
      this.#onceWrappers.set(listener, wrapped);
      super.addEventListener(type, wrapped, options);
    } else {
      set.add(listener);
      super.addEventListener(type, listener, options);
    }
  }

  readonly #onceWrappers = new WeakMap<
    EventListenerOrEventListenerObject,
    EventListener
  >();

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (listener === null) return;
    this.#listeners.get(type)?.delete(listener);
    const wrapped = this.#onceWrappers.get(listener);
    super.removeEventListener(type, wrapped ?? listener, options);
  }

  listenerCount(type?: string): number {
    if (type !== undefined) return this.#listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.#listeners.values()) total += set.size;
    return total;
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.onCloseCall?.(code, reason);
  }

  emitOpen(): void {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  emitMessage(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  emitError(): void {
    this.dispatchEvent(new Event("error"));
  }

  emitClose(wasClean = true, code = 1000): void {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { wasClean, code }));
  }

  asWebSocket(): WebSocket {
    return this as unknown as WebSocket;
  }
}

test("WebSocket: connection failure rejects writable", async () => {
  const { writable } = streamifyWebSocket("ws://localhost:54321");

  const writer = writable.getWriter();

  await assertRejects(async () => {
    await writer.write("test");
  });
});

test("streamifyWebSocket: pre-aborted signal rejects streams without constructing WebSocket", async () => {
  const originalWebSocket = globalThis.WebSocket;
  const ctorSpy = vi.fn();
  globalThis.WebSocket = class extends originalWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      ctorSpy(url, protocols);
      super(url, protocols);
    }
  };
  try {
    const controller = new AbortController();
    const customReason = new DOMException("Timed out", "TimeoutError");
    controller.abort(customReason);

    const { readable, writable } = streamifyWebSocket(
      "ws://localhost:54321",
      "mqtt",
      controller.signal,
    );
    assertEquals(ctorSpy.mock.calls.length, 0);

    const reader = readable.getReader();
    await expect(reader.read()).rejects.toBe(customReason);

    const writer = writable.getWriter();
    await expect(writer.ready).rejects.toBe(customReason);
    await expect(writer.write("hello")).rejects.toBe(customReason);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

test("WebSocketSource: sets binaryType and delivers ArrayBuffer, string, and Blob in FIFO order", async () => {
  const ws = new MockWebSocket(WebSocket.OPEN);
  const readable = new ReadableStream(new WebSocketSource(ws.asWebSocket()));

  assertEquals(ws.binaryType, "arraybuffer");

  const blob = new Blob([new Uint8Array([1, 2, 3])]);
  const ab = new Uint8Array([4, 5]).buffer;
  const u8 = new Uint8Array([6, 7]);
  ws.emitMessage(blob);
  ws.emitMessage("hello");
  ws.emitMessage(ab);
  ws.emitMessage(u8);
  ws.emitClose();

  const reader = readable.getReader();
  const c1 = await reader.read();
  assertEquals(c1.done, false);
  assertEquals(Array.from(c1.value as Uint8Array), [1, 2, 3]);

  const c2 = await reader.read();
  assertEquals(c2.done, false);
  assertEquals(c2.value, "hello");

  const c3 = await reader.read();
  assertEquals(c3.done, false);
  assertEquals(Array.from(c3.value as Uint8Array), [4, 5]);

  const c4 = await reader.read();
  assertEquals(c4.done, false);
  assertEquals(Array.from(c4.value as Uint8Array), [6, 7]);

  const c5 = await reader.read();
  assertEquals(c5.done, true);
  assertEquals(ws.listenerCount(), 0);
});

test("WebSocketSource: closes immediately if WebSocket is already CLOSED", async () => {
  const ws = new MockWebSocket(WebSocket.CLOSED);
  const readable = new ReadableStream(new WebSocketSource(ws.asWebSocket()));
  const reader = readable.getReader();
  const result = await reader.read();
  assertEquals(result.done, true);
  assertEquals(ws.listenerCount(), 0);
});

test("WebSocketSource: cleans up listeners on cancel and error", async () => {
  const wsCancel = new MockWebSocket(WebSocket.OPEN);
  const readableCancel = new ReadableStream(
    new WebSocketSource(wsCancel.asWebSocket()),
  );
  assertEquals(wsCancel.listenerCount(), 3);
  await readableCancel.cancel();
  assertEquals(wsCancel.listenerCount(), 0);
  assertEquals(wsCancel.closeCalls.length, 1);

  const wsErr = new MockWebSocket(WebSocket.OPEN);
  const readableErr = new ReadableStream(
    new WebSocketSource(wsErr.asWebSocket()),
  );
  wsErr.emitError();
  assertEquals(wsErr.listenerCount(), 0);
  await assertRejects(() => readableErr.getReader().read(), Error, "errored");
});

test("WebSocketSink: pre-aborted signal rejects with exact reason without listener leaks", async () => {
  const ws = new MockWebSocket(WebSocket.CONNECTING);
  const controller = new AbortController();
  const reason = new DOMException("Custom timeout", "TimeoutError");
  controller.abort(reason);

  const writable = new WritableStream(
    new WebSocketSink(ws.asWebSocket(), controller.signal),
  );
  const writer = writable.getWriter();
  await expect(writer.closed).rejects.toBe(reason);
  await expect(writer.write("x")).rejects.toBe(reason);
  assertEquals(ws.closeCalls.length, 1);
  assertEquals(ws.listenerCount(), 0);
});

test("WebSocketSink: rejects immediately when WebSocket is already CLOSED or CLOSING", async () => {
  for (const state of [WebSocket.CLOSED, WebSocket.CLOSING]) {
    const ws = new MockWebSocket(state);
    const controller = new AbortController();
    const writable = new WritableStream(
      new WebSocketSink(ws.asWebSocket(), controller.signal),
    );
    const writer = writable.getWriter();
    await assertRejects(() => writer.closed, Error, "closed");
    assertEquals(ws.listenerCount(), 0);
  }
});

test("WebSocketSink: aborting during CONNECTING preserves signal reason and cleans up listeners", async () => {
  const ws = new MockWebSocket(WebSocket.CONNECTING);
  const controller = new AbortController();
  const writable = new WritableStream(
    new WebSocketSink(ws.asWebSocket(), controller.signal),
  );
  const writer = writable.getWriter();

  const customError = new DOMException("Handshake timed out", "TimeoutError");
  controller.abort(customError);

  await expect(writer.closed).rejects.toBe(customError);
  await expect(writer.write("x")).rejects.toBe(customError);
  assertEquals(ws.closeCalls.length, 1);
  assertEquals(ws.listenerCount(), 0);
});

test("WebSocketSink: cleans up permanent listeners on close, abort, unexpected close, and error", async () => {
  // Graceful close
  const wsGraceful = new MockWebSocket(WebSocket.OPEN);
  wsGraceful.onCloseCall = () => {
    wsGraceful.emitClose(true, 1000);
  };
  const wGraceful = new WritableStream(
    new WebSocketSink(wsGraceful.asWebSocket()),
  );
  assertEquals(wsGraceful.listenerCount(), 2);
  await wGraceful.close();
  assertEquals(wsGraceful.listenerCount(), 0);

  // Abort
  const wsAbort = new MockWebSocket(WebSocket.OPEN);
  const wAbort = new WritableStream(new WebSocketSink(wsAbort.asWebSocket()));
  assertEquals(wsAbort.listenerCount(), 2);
  await wAbort.abort(new Error("stop"));
  assertEquals(wsAbort.listenerCount(), 0);
  assertEquals(wsAbort.closeCalls[0]?.code, 4000);

  // Unexpected close
  const wsUnexpected = new MockWebSocket(WebSocket.OPEN);
  const wUnexpected = new WritableStream(
    new WebSocketSink(wsUnexpected.asWebSocket()),
  );
  const writerUnexpected = wUnexpected.getWriter();
  wsUnexpected.emitClose(false, 1006);
  assertEquals(wsUnexpected.listenerCount(), 0);
  await assertRejects(() => writerUnexpected.closed, Error, "unexpectedly");

  // Error
  const wsError = new MockWebSocket(WebSocket.OPEN);
  const wError = new WritableStream(new WebSocketSink(wsError.asWebSocket()));
  const writerError = wError.getWriter();
  wsError.emitError();
  assertEquals(wsError.listenerCount(), 0);
  await assertRejects(() => writerError.closed, Error, "errored");
});

test("WebSocketSink: synchronous throw from ws.close() in close() cleans up listener and rejects", async () => {
  const ws = new MockWebSocket(WebSocket.OPEN);
  ws.onCloseCall = () => {
    throw new DOMException("InvalidAccessError", "InvalidAccessError");
  };
  const writable = new WritableStream(new WebSocketSink(ws.asWebSocket()));
  await assertRejects(
    () => writable.close(),
    DOMException,
    "InvalidAccessError",
  );
  assertEquals(ws.listenerCount(), 0);
});

test("WebSocketSink: write() backpressure timer cancels immediately on abort", async () => {
  vi.useFakeTimers();
  try {
    const ws = new MockWebSocket(WebSocket.OPEN);
    ws.bufferedAmount = 2 * 1024 * 1024;
    const writable = new WritableStream(new WebSocketSink(ws.asWebSocket()));
    const writer = writable.getWriter();

    const writePromise = writer.write(new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(0);
    assertEquals(vi.getTimerCount(), 1);

    const abortError = new Error("abort backpressure");
    const abortPromise = writer.abort(abortError);
    await expect(writePromise).rejects.toBe(abortError);
    await abortPromise;
    assertEquals(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("WebSocketSink: close() waits for bufferedAmount to drain before closing", async () => {
  vi.useFakeTimers();
  try {
    const ws = new MockWebSocket(WebSocket.OPEN);
    ws.bufferedAmount = 512;
    ws.onCloseCall = () => {
      ws.emitClose(true, 1000);
    };
    const writable = new WritableStream(new WebSocketSink(ws.asWebSocket()));

    let closed = false;
    const closePromise = writable.close().then(() => {
      closed = true;
    });

    await vi.advanceTimersByTimeAsync(15);
    assertEquals(closed, false);
    assertEquals(ws.closeCalls.length, 0);

    ws.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(15);
    await closePromise;
    assertEquals(closed, true);
    assertEquals(ws.closeCalls.length, 1);
    assertEquals(ws.closeCalls[0]?.code, 1000);
    assertEquals(ws.listenerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("WebSocketSink: close() rejects immediately if socket closes while bufferedAmount > 0", async () => {
  vi.useFakeTimers();
  try {
    const ws = new MockWebSocket(WebSocket.OPEN);
    ws.bufferedAmount = 512;
    const writable = new WritableStream(new WebSocketSink(ws.asWebSocket()));

    const closePromise = writable.close();
    await vi.advanceTimersByTimeAsync(0);
    ws.emitClose(false, 1006);

    await assertRejects(() => closePromise, Error, "closed");
    assertEquals(ws.listenerCount(), 0);
    assertEquals(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("WebSocketSink: write() takes synchronous fast path below threshold and async path on backpressure", async () => {
  vi.useFakeTimers();
  try {
    const ws = new MockWebSocket(WebSocket.OPEN);
    const sink = new WebSocketSink(ws.asWebSocket());

    // Below 1 MiB: synchronous fast path returns undefined (no Promise allocation)
    ws.bufferedAmount = 1024 * 1024;
    const syncResult = sink.write("fast");
    assertEquals(syncResult, undefined);
    assertEquals(ws.sent, ["fast"]);

    // Above 1 MiB: returns a Promise and waits until buffer drains
    ws.bufferedAmount = 1024 * 1024 + 1;
    const asyncResult = sink.write("slow");
    expect(asyncResult).toBeInstanceOf(Promise);
    assertEquals(ws.sent, ["fast"]);

    ws.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(1);
    await asyncResult;
    assertEquals(ws.sent, ["fast", "slow"]);
  } finally {
    vi.useRealTimers();
  }
});

test("WebSocketSink: close() drain uses adaptive backoff (1ms -> 2ms -> 4ms -> 10ms cap)", async () => {
  vi.useFakeTimers();
  try {
    const ws = new MockWebSocket(WebSocket.OPEN);
    ws.bufferedAmount = 512;
    ws.onCloseCall = () => {
      ws.emitClose(true, 1000);
    };
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const writable = new WritableStream(new WebSocketSink(ws.asWebSocket()));
      let closed = false;
      const closePromise = writable.close().then(() => {
        closed = true;
      });

      // Let 1ms, 2ms, 4ms, 10ms, 10ms timers schedule
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1); // fires 1ms, schedules 2ms
      await vi.advanceTimersByTimeAsync(2); // fires 2ms, schedules 4ms
      await vi.advanceTimersByTimeAsync(4); // fires 4ms, schedules 10ms
      await vi.advanceTimersByTimeAsync(10); // fires 10ms, schedules 10ms
      assertEquals(closed, false);

      const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
      assertEquals(delays, [1, 2, 4, 10, 10]);

      ws.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(10);
      await closePromise;
      assertEquals(closed, true);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  } finally {
    vi.useRealTimers();
  }
});
