/**
 * Copyright 2023-2026 Bernd Amend. BSD-3 license.
 * For environments that don't have a WebSocketStream we use the implementation from https://streams.spec.whatwg.org/#example-both
 */
export function streamifyWebSocket(
  url: string | URL,
  protocols?: string | string[],
  signal?: AbortSignal,
): {
  readable: ReadableStream<string | Uint8Array<ArrayBuffer>>;
  writable: WritableStream<Parameters<WebSocket["send"]>[0]>;
} {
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

  start(
    controller: ReadableStreamDefaultController<
      string | Uint8Array<ArrayBuffer>
    >,
  ) {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.data instanceof ArrayBuffer)
        controller.enqueue(new Uint8Array(event.data));
      else if (typeof event.data === "string") controller.enqueue(event.data);
    };
    const onClose = () => {
      this.#cleanup?.();
      controller.close();
    };
    const onError = () => {
      this.#cleanup?.();
      controller.error(new Error("The WebSocket errored!"));
    };
    this.#cleanup = () => {
      this._ws.removeEventListener("message", onMessage);
      this._ws.removeEventListener("close", onClose);
      this._ws.removeEventListener("error", onError);
    };
    this._ws.addEventListener("message", onMessage);
    this._ws.addEventListener("close", onClose);
    this._ws.addEventListener("error", onError);
  }

  cancel() {
    this.#cleanup?.();
    this._ws.close();
  }
}

export class WebSocketSink {
  private _ws: WebSocket;
  #closing = false;
  #writeSignal?: AbortSignal;
  constructor(
    ws: WebSocket,
    private readonly signal?: AbortSignal,
  ) {
    this._ws = ws;
  }

  start(controller: WritableStreamDefaultController): Promise<void> {
    this.#writeSignal = controller.signal;
    this._ws.addEventListener(
      "close",
      () => {
        if (!this.#closing)
          controller.error(
            new Error("The server closed the connection unexpectedly!"),
          );
      },
      { once: true },
    );
    this._ws.addEventListener("error", () => {
      controller.error(new Error("The WebSocket errored!"));
    });

    if (this.signal?.aborted) {
      this._ws.close();
      return Promise.reject(
        Error.isError(this.signal.reason)
          ? this.signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    }
    if (this._ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this._ws.removeEventListener("open", onOpen);
        this._ws.removeEventListener("error", onError);
        this._ws.removeEventListener("close", onClose);
        this.signal?.removeEventListener("abort", onAbort);
        controller.signal.removeEventListener("abort", onAbort);
      };

      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("The WebSocket errored!"));
      };
      const onClose = () => {
        cleanup();
        reject(new Error("The connection was closed!"));
      };

      const onAbort = () => {
        cleanup();
        reject(new DOMException("WebSocket opening was aborted", "AbortError"));
        this._ws.close();
      };
      this.signal?.addEventListener("abort", onAbort, { once: true });
      controller.signal.addEventListener("abort", onAbort, { once: true });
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
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    this.#writeSignal?.throwIfAborted();
    if (this._ws.readyState !== WebSocket.OPEN)
      throw new Error("The WebSocket is not open");
    this._ws.send(chunk);
  }

  close(): Promise<void> {
    return this._closeWS(1000);
  }

  abort(_reason?: Error): Promise<void> {
    this.#closing = true;
    this._ws.close(4000);
    return Promise.resolve();
  }

  _closeWS(code?: number, reasonString?: string): Promise<void> {
    this.#closing = true;
    if (this._ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this._ws.addEventListener(
        "close",
        (e) => {
          if (e.wasClean) {
            resolve();
          } else {
            reject(new Error("The connection was not closed cleanly"));
          }
        },
        { once: true },
      );
      this._ws.close(code, reasonString);
    });
  }
}
