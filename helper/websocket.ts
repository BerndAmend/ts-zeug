/**
 * Copyright 2023-2026 Bernd Amend. BSD-3 license.
 * For environments that don't have a WebSocketStream we use the implementation from https://streams.spec.whatwg.org/#example-both
 */
function toError(value: unknown): Error {
  if (Error.isError(value)) return value;
  try {
    return new Error(String(value), { cause: value });
  } catch {
    return new Error("Operation failed with a non-Error value", {
      cause: value,
    });
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason !== undefined
    ? toError(reason)
    : new DOMException("Aborted", "AbortError");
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

export class WebSocketSource {
  private _ws: WebSocket;
  constructor(ws: WebSocket) {
    this._ws = ws;
  }

  #cleanup?: () => void;
  #closed = false;

  start(
    controller: ReadableStreamDefaultController<
      string | Uint8Array<ArrayBuffer>
    >,
  ) {
    if (this._ws.readyState === WebSocket.CLOSED) {
      this.#closed = true;
      controller.close();
      return;
    }

    if (this._ws.binaryType !== "arraybuffer") {
      try {
        this._ws.binaryType = "arraybuffer";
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
      if (data instanceof ArrayBuffer) {
        const chunk = new Uint8Array(data);
        if (pending) {
          const current = pending
            .then(() => {
              enqueue(chunk);
            })
            .finally(() => {
              if (pending === current) pending = undefined;
            });
          pending = current;
        } else {
          enqueue(chunk);
        }
      } else if (typeof data === "string") {
        if (pending) {
          const current = pending
            .then(() => {
              enqueue(data);
            })
            .finally(() => {
              if (pending === current) pending = undefined;
            });
          pending = current;
        } else {
          enqueue(data);
        }
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        const arrayBufferPromise = data.arrayBuffer();
        const prev = pending ?? Promise.resolve();
        const current = prev
          .then(async () => {
            const buf = await arrayBufferPromise;
            enqueue(new Uint8Array(buf));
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
      this._ws.removeEventListener("message", onMessage);
      this._ws.removeEventListener("close", onClose);
      this._ws.removeEventListener("error", onError);
      this.#cleanup = undefined;
    };
    this._ws.addEventListener("message", onMessage);
    this._ws.addEventListener("close", onClose);
    this._ws.addEventListener("error", onError);
  }

  cancel() {
    this.#closed = true;
    this.#cleanup?.();
    try {
      if (
        this._ws.readyState !== WebSocket.CLOSED &&
        this._ws.readyState !== WebSocket.CLOSING
      ) {
        this._ws.close();
      }
    } catch {
      // ignore
    }
  }
}

export class WebSocketSink {
  private _ws: WebSocket;
  #closing = false;
  #writeSignal?: AbortSignal;
  #cleanup?: () => void;
  constructor(
    ws: WebSocket,
    private readonly signal?: AbortSignal,
  ) {
    this._ws = ws;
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
      this._ws.removeEventListener("close", onClose);
      this._ws.removeEventListener("error", onError);
      this.#cleanup = undefined;
    };
    this._ws.addEventListener("close", onClose, { once: true });
    this._ws.addEventListener("error", onError);
  }

  #waitTick(): Promise<void> {
    const signal = this.#writeSignal;
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }
    return new Promise<void>((resolve, reject) => {
      if (!signal) {
        setTimeout(resolve, 10);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortReason(signal));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, 10);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  start(controller: WritableStreamDefaultController): Promise<void> {
    this.#writeSignal = controller.signal;

    if (this.signal?.aborted) {
      this.#closing = true;
      try {
        if (
          this._ws.readyState !== WebSocket.CLOSED &&
          this._ws.readyState !== WebSocket.CLOSING
        ) {
          this._ws.close();
        }
      } catch {
        // ignore
      }
      return Promise.reject(abortReason(this.signal));
    }

    if (
      this._ws.readyState === WebSocket.CLOSED ||
      this._ws.readyState === WebSocket.CLOSING
    ) {
      return Promise.reject(new Error("The connection was closed!"));
    }

    if (this._ws.readyState === WebSocket.OPEN) {
      this.#attachPermanentListeners(controller);
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this._ws.removeEventListener("open", onOpen);
        this._ws.removeEventListener("error", onError);
        this._ws.removeEventListener("close", onClose);
        this.signal?.removeEventListener("abort", onSignalAbort);
        controller.signal.removeEventListener("abort", onControllerAbort);
      };

      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#attachPermanentListeners(controller);
        resolve();
      };
      const onError = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("The WebSocket errored!"));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("The connection was closed!"));
      };
      const abortOpening = (signal: AbortSignal) => {
        if (settled) return;
        settled = true;
        this.#closing = true;
        cleanup();
        try {
          if (
            this._ws.readyState !== WebSocket.CLOSED &&
            this._ws.readyState !== WebSocket.CLOSING
          ) {
            this._ws.close();
          }
        } catch {
          // ignore
        }
        reject(abortReason(signal));
      };
      const onSignalAbort = () => {
        if (this.signal) abortOpening(this.signal);
      };
      const onControllerAbort = () => {
        abortOpening(controller.signal);
      };

      this.signal?.addEventListener("abort", onSignalAbort, { once: true });
      controller.signal.addEventListener("abort", onControllerAbort, {
        once: true,
      });
      this._ws.addEventListener("open", onOpen);
      this._ws.addEventListener("error", onError);
      this._ws.addEventListener("close", onClose);
    });
  }

  async write(chunk: Parameters<WebSocket["send"]>[0]) {
    while (
      this._ws.readyState === WebSocket.OPEN &&
      this._ws.bufferedAmount > 1024 * 1024
    ) {
      this.#writeSignal?.throwIfAborted();
      await this.#waitTick();
    }
    this.#writeSignal?.throwIfAborted();
    if (this._ws.readyState !== WebSocket.OPEN)
      throw new Error("The WebSocket is not open");
    this._ws.send(chunk);
  }

  async close(): Promise<void> {
    while (
      this._ws.readyState === WebSocket.OPEN &&
      this._ws.bufferedAmount > 0
    ) {
      this.#writeSignal?.throwIfAborted();
      await this.#waitTick();
    }
    this.#writeSignal?.throwIfAborted();
    return this.#closeWS(1000);
  }

  abort(_reason?: unknown): Promise<void> {
    this.#closing = true;
    this.#cleanup?.();
    try {
      if (
        this._ws.readyState !== WebSocket.CLOSED &&
        this._ws.readyState !== WebSocket.CLOSING
      ) {
        this._ws.close(4000);
      }
    } catch {
      // ignore
    }
    return Promise.resolve();
  }

  #closeWS(code?: number, reasonString?: string): Promise<void> {
    this.#closing = true;
    this.#cleanup?.();
    if (this._ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onClose = (e: CloseEvent) => {
        if (e.wasClean) {
          resolve();
        } else {
          reject(new Error("The connection was not closed cleanly"));
        }
      };
      this._ws.addEventListener("close", onClose, { once: true });
      try {
        this._ws.close(code, reasonString);
      } catch (e: unknown) {
        this._ws.removeEventListener("close", onClose);
        reject(toError(e));
      }
    });
  }
}
