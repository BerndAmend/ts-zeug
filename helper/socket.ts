/**
 * Socket utilities for Node.js and Bun environments.
 * Provides Web-standard stream wrappers around Node.js net and tls sockets.
 *
 * @module
 * @license MIT
 * @copyright 2026 Bernd Amend
 */

// Type-only imports are erased at runtime, so importing this module never
// pulls in the Node.js built-ins (important for browser bundles).
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";

export type NodeLowLevelConnection = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array | string>;
};

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (Error.isError(reason)) return reason;
  if (reason === undefined) return new DOMException("Aborted", "AbortError");
  return new Error("The connection attempt was aborted", {
    cause: reason,
  });
}

function guardDestroyedSocketError(socket: Socket | TLSSocket): void {
  if (socket.closed || socket.listenerCount("error") > 0) return;
  const noop = () => {
    // Absorb queued errors emitted during socket teardown.
  };
  socket.once("error", noop);
  socket.once("close", () => {
    socket.off("error", noop);
  });
}

/**
 * Waits until a socket is connected. The returned promise settles exactly once
 * and removes its abort listener when the socket closes, errors or connects.
 */
function waitForConnection(
  socket: Socket | TLSSocket,
  event: "connect" | "secureConnect",
  signal?: AbortSignal,
): Promise<NodeLowLevelConnection> {
  const { promise, resolve, reject } =
    Promise.withResolvers<NodeLowLevelConnection>();
  let settled = false;

  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    socket.off(event, succeed);
    socket.off("error", onError);
    socket.off("close", onClose);
  };
  const succeed = () => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve(wrapSocket(socket));
  };
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    cleanup();
    // Attach a no-op error listener before destroy() so any error queued on
    // nextTick cannot crash the process as an unhandled 'error' event.
    socket.on("error", () => {
      // ignore
    });
    try {
      socket.destroy();
    } catch {
      // ignore
    }
    reject(Error.isError(error) ? error : new Error(String(error)));
  };
  const onAbort = () => {
    if (signal !== undefined) fail(abortReason(signal));
  };
  const onError = (error: Error) => {
    fail(error);
  };
  const onClose = () => {
    fail(new Error("Connection closed before it was established"));
  };

  if (signal?.aborted) {
    fail(abortReason(signal));
    return promise;
  }

  socket.once(event, succeed);
  socket.once("error", onError);
  socket.once("close", onClose);
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

/**
 * Establishes a TCP connection using Node.js/Bun's net module.
 * @param hostname - The destination hostname (without IPv6 brackets)
 * @param port - The destination port
 * @param signal - Optional abort signal that destroys the socket
 * @returns A promise resolving to a WebStream-wrapped socket
 */
export async function connectTcp(
  hostname: string,
  port: number,
  signal?: AbortSignal,
): Promise<NodeLowLevelConnection> {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const { default: net } = await import("node:net");
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const socket = net.connect({ host: hostname, port });
  return waitForConnection(socket, "connect", signal);
}

/**
 * Establishes a TLS connection using Node.js/Bun's tls module.
 * @param hostname - The destination hostname (without IPv6 brackets)
 * @param port - The destination port
 * @param signal - Optional abort signal that destroys the socket
 * @returns A promise resolving to a WebStream-wrapped socket
 */
export async function connectTls(
  hostname: string,
  port: number,
  signal?: AbortSignal,
): Promise<NodeLowLevelConnection> {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const [{ default: tls }, { default: net }] = await Promise.all([
    import("node:tls"),
    import("node:net"),
  ]);
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const socket = tls.connect({
    host: hostname,
    port,
    servername: net.isIP(hostname) === 0 ? hostname : undefined,
  });
  return waitForConnection(socket, "secureConnect", signal);
}

/**
 * Establishes a Unix domain socket connection using Node.js/Bun's net module.
 * Works on Deno as well (via its Node.js compatibility layer).
 * @param path - The filesystem path of the Unix domain socket
 * @param signal - Optional abort signal that destroys the socket
 * @returns A promise resolving to a WebStream-wrapped socket
 */
export async function connectUnix(
  path: string,
  signal?: AbortSignal,
): Promise<NodeLowLevelConnection> {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const { default: net } = await import("node:net");
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const socket = net.connect({ path });
  return waitForConnection(socket, "connect", signal);
}

/**
 * Wraps a Node.js socket into Web-standard Readable and Writable streams.
 * @param socket - The Node.js socket instance
 * @returns An object containing the wrapped streams
 */
export function wrapSocket(socket: Socket | TLSSocket): NodeLowLevelConnection {
  // Disable Nagle's algorithm: MQTT packets are small and latency-sensitive,
  // and coalescing them can delay PUBLISH/PINGREQ by up to ~40 ms.
  try {
    socket.setNoDelay(true);
  } catch {
    // Not supported for every socket type/platform (e.g. some Unix sockets).
  }

  // The socket can emit `end`/`error`/`close` even after the stream was
  // cancelled, and the controller must not be touched once it has been closed
  // or errored.
  let closed = false;
  let cleanupReadable = () => {
    // Replaced once readable.start() attaches listeners.
  };
  const closeReadable = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    error?: Error,
  ) => {
    if (closed) return;
    closed = true;
    cleanupReadable();
    try {
      if (error === undefined) controller.close();
      else controller.error(error);
    } catch {
      // The controller may already be closed (e.g. after cancel()).
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      const onError = (err: Error) => {
        closeReadable(controller, err);
      };
      const onData = (chunk: Uint8Array) => {
        if (closed) return;
        controller.enqueue(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
        // Apply backpressure: pause the socket until the consumer reads again.
        const desiredSize = controller.desiredSize;
        if (desiredSize !== null && desiredSize <= 0) {
          socket.pause();
        }
      };
      const onEnd = () => {
        closeReadable(controller);
      };
      // A locally destroyed socket emits `close` without `end`/`error`.
      const onClose = () => {
        closeReadable(controller);
      };
      cleanupReadable = () => {
        socket.off("data", onData);
        socket.off("end", onEnd);
        socket.off("close", onClose);
        socket.off("error", onError);
      };

      if (socket.destroyed) {
        guardDestroyedSocketError(socket);
        closeReadable(controller, socket.errored ?? undefined);
        return;
      }
      if (socket.readableEnded) {
        closeReadable(controller);
        return;
      }

      socket.on("error", onError);
      socket.on("data", onData);
      socket.on("end", onEnd);
      socket.on("close", onClose);
    },
    pull() {
      if (!closed) socket.resume();
    },
    cancel() {
      closed = true;
      cleanupReadable();
      guardDestroyedSocketError(socket);
      socket.destroy();
    },
  });

  let cleanupWritable = () => {
    // Replaced once writable.start() attaches listeners.
  };

  const writable = new WritableStream({
    start(controller) {
      const onWritableError = (err: Error) => {
        cleanupWritable();
        controller.error(err);
      };
      const onWritableClose = () => {
        cleanupWritable();
        controller.error(new Error("The socket was closed"));
      };
      cleanupWritable = () => {
        socket.off("error", onWritableError);
        socket.off("close", onWritableClose);
      };

      if (socket.destroyed) {
        guardDestroyedSocketError(socket);
        controller.error(socket.errored ?? new Error("The socket was closed"));
        return;
      }

      socket.on("error", onWritableError);
      socket.on("close", onWritableClose);
    },
    write(chunk: Uint8Array | string) {
      if (socket.destroyed) {
        return Promise.reject(new Error("The socket was closed"));
      }
      return new Promise((resolve, reject) => {
        try {
          socket.write(chunk, (err) => {
            if (err) reject(Error.isError(err) ? err : new Error(String(err)));
            else resolve();
          });
        } catch (e: unknown) {
          reject(Error.isError(e) ? e : new Error(String(e)));
        }
      });
    },
    close() {
      cleanupWritable();
      // Wait for the writable side to flush, and surface errors that happen
      // before the FIN is handed to the kernel.
      return new Promise<void>((resolve, reject) => {
        if (socket.writableFinished) {
          resolve();
          return;
        }
        if (socket.destroyed) {
          reject(socket.errored ?? new Error("The socket was closed"));
          return;
        }
        let settled = false;
        const done = (error?: Error) => {
          if (settled) return;
          settled = true;
          socket.off("error", onError);
          socket.off("finish", onFinish);
          socket.off("close", onClose);
          if (error === undefined) resolve();
          else reject(error);
        };
        const onError = (error: Error) => {
          done(error);
        };
        const onFinish = () => {
          done();
        };
        // A peer that destroys the socket before the FIN is flushed emits
        // `close` without `finish`.
        const onClose = () => {
          done(new Error("The socket closed before finishing"));
        };
        socket.once("error", onError);
        socket.once("finish", onFinish);
        socket.once("close", onClose);
        try {
          socket.end();
        } catch (e: unknown) {
          done(Error.isError(e) ? e : new Error(String(e)));
        }
      });
    },
    abort() {
      cleanupWritable();
      guardDestroyedSocketError(socket);
      // WritableStream.abort() is used for forced shutdown (e.g. keep-alive
      // timeout). Destroying the socket also unblocks the readable side.
      socket.destroy();
    },
  });

  return { readable, writable };
}
