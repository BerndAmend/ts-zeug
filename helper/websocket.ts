/**
 * Copyright 2023-2026 Bernd Amend. BSD-3 license.
 * For environments that don't have a WebSocketStream we use the implementation from https://streams.spec.whatwg.org/#example-both
 */
import { abortReason, isArrayBuffer, toError } from "./internal.ts";

function safeClose(ws: WebSocket, code?: number): void {
  try {
    if (
      ws.readyState !== WebSocket.CLOSED &&
      ws.readyState !== WebSocket.CLOSING
    ) {
      ws.close(code);
    }
  } catch {
    // ignore
  }
}

export function streamifyWebSocket(
  url: string | URL,
  protocols?: string | string[],
  signal?: AbortSignal,
): {
  readable: ReadableStream<string | Uint8Array<ArrayBuffer>>;
  writable: WritableStream<Parameters<WebSocket["send"]>[0]>;
} {
  if (signal?.aborted) {
    const reason = abortReason(signal);
    return {
      readable: new ReadableStream({
        start(controller) {
          controller.error(reason);
        },
      }),
      writable: new WritableStream({
        start() {
          return Promise.reject(reason);
        },
      }),
    };
  }

  const ws = new WebSocket(url, protocols);
  ws.binaryType = "arraybuffer";

  return {
    readable: new ReadableStream(new WebSocketSource(ws)),
    writable: new WritableStream(new WebSocketSink(ws, signal)),
  };
}

/**
 * Opens a WebSocket, waits for the `open` event (optionally validating the
 * negotiated subprotocol), and returns Web Streams wrapping it.
 */
export function openWebSocket(
  url: string | URL,
  options?: {
    protocols?: string | string[];
    expectedProtocol?: string;
    signal?: AbortSignal;
  },
): Promise<{
  readable: ReadableStream<string | Uint8Array<ArrayBuffer>>;
  writable: WritableStream<Parameters<WebSocket["send"]>[0]>;
}> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options?.protocols);
    ws.binaryType = "arraybuffer";
    let settled = false;

    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error, closeSocket = true) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (closeSocket) safeClose(ws);
      reject(error);
    };

    const onOpen = () => {
      if (settled) return;
      if (
        options?.expectedProtocol !== undefined &&
        ws.protocol !== options.expectedProtocol
      ) {
        fail(
          new Error(
            `WebSocket server did not select the '${options.expectedProtocol}' subprotocol (got '${ws.protocol}')`,
          ),
        );
        return;
      }
      settled = true;
      cleanup();
      resolve({
        readable: new ReadableStream(new WebSocketSource(ws)),
        writable: new WritableStream(new WebSocketSink(ws)),
      });
    };

    const onError = () => {
      fail(new Error("The WebSocket errored!"));
    };

    const onClose = () => {
      fail(new Error("The connection was closed!"), false);
    };

    const onAbort = () => {
      fail(abortReason(signal));
    };

    if (ws.readyState === WebSocket.OPEN) {
      onOpen();
      return;
    }
    if (
      ws.readyState === WebSocket.CLOSING ||
      ws.readyState === WebSocket.CLOSED
    ) {
      onClose();
      return;
    }

    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class WebSocketSource {
  #ws: WebSocket;
  #cleanup?: () => void;
  #closed = false;

  constructor(ws: WebSocket) {
    this.#ws = ws;
  }

  start(
    controller: ReadableStreamDefaultController<
      string | Uint8Array<ArrayBuffer>
    >,
  ) {
    if (this.#ws.readyState === WebSocket.CLOSED) {
      this.#closed = true;
      controller.close();
      return;
    }

    if (this.#ws.binaryType !== "arraybuffer") {
      try {
        this.#ws.binaryType = "arraybuffer";
      } catch {
        // Some custom/mock WebSocket implementations may have a read-only binaryType.
      }
    }

    let pending: Promise<void> | undefined;

    const enqueue = (chunk: string | Uint8Array<ArrayBuffer>) => {
      if (this.#closed) return;
      try {
        controller.enqueue(chunk);
      } catch {
        // Stream may already be closed or cancelled.
      }
    };

    const enqueueInOrder = (chunk: string | Uint8Array<ArrayBuffer>) => {
      if (!pending) {
        enqueue(chunk);
        return;
      }
      const current = pending
        .then(() => {
          enqueue(chunk);
        })
        .finally(() => {
          if (pending === current) pending = undefined;
        });
      pending = current;
    };

    const finish = (error?: Error) => {
      if (this.#closed) return;
      this.#closed = true;
      try {
        if (error === undefined) controller.close();
        else controller.error(error);
      } catch {
        // Stream may already be closed or errored.
      }
    };

    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (isArrayBuffer(data)) {
        enqueueInOrder(new Uint8Array(data));
      } else if (typeof data === "string") {
        enqueueInOrder(data);
      } else if (ArrayBuffer.isView(data)) {
        enqueueInOrder(
          new Uint8Array(
            data.buffer as ArrayBuffer,
            data.byteOffset,
            data.byteLength,
          ),
        );
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        const arrayBufferPromise = data.arrayBuffer();
        const prev = pending ?? Promise.resolve();
        const current = prev
          .then(async () => {
            enqueue(new Uint8Array(await arrayBufferPromise));
          })
          .catch((e: unknown) => {
            this.#cleanup?.();
            finish(toError(e));
          })
          .finally(() => {
            if (pending === current) pending = undefined;
          });
        pending = current;
      }
    };

    const onClose = () => {
      this.#cleanup?.();
      if (pending) {
        void pending.then(() => {
          finish();
        });
      } else {
        finish();
      }
    };

    const onError = () => {
      this.#cleanup?.();
      finish(new Error("The WebSocket errored!"));
    };

    this.#cleanup = () => {
      this.#ws.removeEventListener("message", onMessage);
      this.#ws.removeEventListener("close", onClose);
      this.#ws.removeEventListener("error", onError);
      this.#cleanup = undefined;
    };
    this.#ws.addEventListener("message", onMessage);
    this.#ws.addEventListener("close", onClose);
    this.#ws.addEventListener("error", onError);
  }

  cancel() {
    this.#closed = true;
    this.#cleanup?.();
    safeClose(this.#ws);
  }
}

const MAX_BUFFERED_AMOUNT = 1024 * 1024;
const INITIAL_BACKPRESSURE_DELAY_MS = 1;
const MAX_BACKPRESSURE_DELAY_MS = 10;

export class WebSocketSink {
  #ws: WebSocket;
  #signal?: AbortSignal;
  #closing = false;
  #writeSignal?: AbortSignal;
  #cleanup?: () => void;

  constructor(ws: WebSocket, signal?: AbortSignal) {
    this.#ws = ws;
    this.#signal = signal;
  }

  #attachPermanentListeners(controller: WritableStreamDefaultController) {
    const onClose = () => {
      this.#cleanup?.();
      if (!this.#closing) {
        controller.error(
          new Error("The server closed the connection unexpectedly!"),
        );
      }
    };
    const onError = () => {
      this.#cleanup?.();
      controller.error(new Error("The WebSocket errored!"));
    };
    this.#cleanup = () => {
      this.#ws.removeEventListener("close", onClose);
      this.#ws.removeEventListener("error", onError);
      this.#cleanup = undefined;
    };
    this.#ws.addEventListener("close", onClose, { once: true });
    this.#ws.addEventListener("error", onError);
  }

  #waitTick(delayMs: number): Promise<void> {
    const signal = this.#writeSignal;
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.#ws.removeEventListener("close", onClose);
        this.#ws.removeEventListener("error", onError);
        if (error === undefined) resolve();
        else reject(error);
      };
      const onAbort = () => {
        settle(abortReason(signal));
      };
      const onClose = () => {
        settle(new Error("The connection was closed!"));
      };
      const onError = () => {
        settle(new Error("The WebSocket errored!"));
      };
      const timer = setTimeout(() => {
        settle();
      }, delayMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#ws.addEventListener("close", onClose, { once: true });
      this.#ws.addEventListener("error", onError, { once: true });
    });
  }

  async #waitForBufferDrain(maxBufferedAmount: number): Promise<void> {
    let delayMs = INITIAL_BACKPRESSURE_DELAY_MS;
    while (
      this.#ws.readyState === WebSocket.OPEN &&
      this.#ws.bufferedAmount > maxBufferedAmount
    ) {
      await this.#waitTick(delayMs);
      delayMs = delayMs < 4 ? delayMs * 2 : MAX_BACKPRESSURE_DELAY_MS;
    }
    if (this.#writeSignal?.aborted) throw abortReason(this.#writeSignal);
  }

  start(controller: WritableStreamDefaultController): Promise<void> {
    this.#writeSignal = controller.signal;
    const signal = this.#signal;

    if (signal?.aborted) {
      this.#closing = true;
      safeClose(this.#ws);
      return Promise.reject(abortReason(signal));
    }

    if (
      this.#ws.readyState === WebSocket.CLOSED ||
      this.#ws.readyState === WebSocket.CLOSING
    ) {
      return Promise.reject(new Error("The connection was closed!"));
    }

    if (this.#ws.readyState === WebSocket.OPEN) {
      this.#attachPermanentListeners(controller);
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.#ws.removeEventListener("open", onOpen);
        this.#ws.removeEventListener("error", onError);
        this.#ws.removeEventListener("close", onClose);
        signal?.removeEventListener("abort", onSignalAbort);
        controller.signal.removeEventListener("abort", onControllerAbort);
      };
      const fail = (error: Error, closeSocket = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (closeSocket) {
          this.#closing = true;
          safeClose(this.#ws);
        }
        reject(error);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#attachPermanentListeners(controller);
        resolve();
      };
      const onError = () => {
        fail(new Error("The WebSocket errored!"));
      };
      const onClose = () => {
        fail(new Error("The connection was closed!"));
      };
      const onSignalAbort = () => {
        fail(abortReason(signal), true);
      };
      const onControllerAbort = () => {
        fail(abortReason(controller.signal), true);
      };

      signal?.addEventListener("abort", onSignalAbort, { once: true });
      controller.signal.addEventListener("abort", onControllerAbort, {
        once: true,
      });
      this.#ws.addEventListener("open", onOpen);
      this.#ws.addEventListener("error", onError);
      this.#ws.addEventListener("close", onClose);
    });
  }

  write(chunk: Parameters<WebSocket["send"]>[0]): void | Promise<void> {
    if (this.#writeSignal?.aborted) {
      return Promise.reject(abortReason(this.#writeSignal));
    }
    if (this.#ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("The WebSocket is not open"));
    }
    if (this.#ws.bufferedAmount <= MAX_BUFFERED_AMOUNT) {
      this.#ws.send(chunk);
      return;
    }
    return this.#writeAfterDrain(chunk);
  }

  async #writeAfterDrain(
    chunk: Parameters<WebSocket["send"]>[0],
  ): Promise<void> {
    await this.#waitForBufferDrain(MAX_BUFFERED_AMOUNT);
    if (this.#ws.readyState !== WebSocket.OPEN) {
      throw new Error("The WebSocket is not open");
    }
    this.#ws.send(chunk);
  }

  async close(): Promise<void> {
    await this.#waitForBufferDrain(0);
    this.#closing = true;
    this.#cleanup?.();
    if (this.#ws.readyState === WebSocket.CLOSED) return;
    return new Promise((resolve, reject) => {
      const onClose = (e: CloseEvent) => {
        if (e.wasClean) {
          resolve();
        } else {
          reject(new Error("The connection was not closed cleanly"));
        }
      };
      this.#ws.addEventListener("close", onClose, { once: true });
      try {
        this.#ws.close(1000);
      } catch (e: unknown) {
        this.#ws.removeEventListener("close", onClose);
        reject(toError(e));
      }
    });
  }

  abort(_reason?: unknown): Promise<void> {
    this.#closing = true;
    this.#cleanup?.();
    safeClose(this.#ws, 4000);
    return Promise.resolve();
  }
}
