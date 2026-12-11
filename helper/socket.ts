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
  return Error.isError(signal.reason)
    ? signal.reason
    : new Error("The connection attempt was aborted", {
        cause: signal.reason,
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
  const { default: net } = await import("node:net");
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
  const { default: tls } = await import("node:tls");
  const socket = tls.connect(port, hostname);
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
  const { default: net } = await import("node:net");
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
  const closeReadable = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    error?: Error,
  ) => {
    if (closed) return;
    closed = true;
    try {
      if (error === undefined) controller.close();
      else controller.error(error);
    } catch {
      // The controller may already be closed (e.g. after cancel()).
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      // Always attach an error listener so a queued error event on an already
      // destroyed socket cannot crash the process as an unhandled error.
      socket.on("error", (err: Error) => {
        closeReadable(controller, err);
      });
      if (socket.destroyed) {
        closeReadable(controller);
        return;
      }
      socket.on("data", (chunk: Uint8Array) => {
        if (closed) return;
        controller.enqueue(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
        // Apply backpressure: pause the socket until the consumer reads again.
        const desiredSize = controller.desiredSize;
        if (desiredSize !== null && desiredSize <= 0) {
          socket.pause();
        }
      });
      socket.on("end", () => {
        closeReadable(controller);
      });
      // A locally destroyed socket emits `close` without `end`/`error`.
      socket.on("close", () => {
        closeReadable(controller);
      });
    },
    pull() {
      if (!closed) socket.resume();
    },
    cancel() {
      closed = true;
      socket.destroy();
    },
  });

  const writable = new WritableStream({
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
      // Wait for the writable side to flush, and surface errors that happen
      // before the FIN is handed to the kernel. Resolves early when there is
      // nothing left to flush or the socket is already gone.
      return new Promise<void>((resolve, reject) => {
        if (socket.destroyed || socket.writableFinished) {
          resolve();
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
          done();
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
      // WritableStream.abort() is used for forced shutdown (e.g. keep-alive
      // timeout). Destroying the socket also unblocks the readable side.
      socket.destroy();
    },
  });

  return { readable, writable };
}
