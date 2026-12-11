/**
 * Browser stub for the Node.js socket transport.
 *
 * The real transport ({@link ./socket.ts}) wraps the Node.js net/tls modules,
 * which cannot be bundled for the browser. `package.json` maps `#socket`
 * (`imports["#socket"]`) to this stub for browser bundlers. Raw TCP/TLS/Unix
 * sockets are unavailable in the browser — the MQTT client uses the WebSocket
 * transport there, so this code is never reached at runtime.
 *
 * @module
 * @license MIT
 * @copyright 2026 Bernd Amend
 */

/**
 * A Web-standard stream wrapper around a socket, mirroring the type exported by
 * {@link ./socket.ts}.
 */
export type NodeLowLevelConnection = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array | string>;
};

function unsupportedError(): Error {
  return new Error(
    "The TCP/TLS/Unix socket transport is not available in the browser. " +
      "Use a ws:// or wss:// MQTT address instead.",
  );
}

/**
 * Establishes a TCP connection. Always rejects in the browser.
 * @throws Always.
 */
export function connectTcp(
  _hostname: string,
  _port: number,
  _signal?: AbortSignal,
): Promise<NodeLowLevelConnection> {
  return Promise.reject(unsupportedError());
}

/**
 * Establishes a TLS connection. Always rejects in the browser.
 * @throws Always.
 */
export function connectTls(
  _hostname: string,
  _port: number,
  _signal?: AbortSignal,
): Promise<NodeLowLevelConnection> {
  return Promise.reject(unsupportedError());
}

/**
 * Establishes a Unix domain socket connection. Always rejects in the browser.
 * @throws Always.
 */
export function connectUnix(
  _path: string,
  _signal?: AbortSignal,
): Promise<NodeLowLevelConnection> {
  return Promise.reject(unsupportedError());
}

/**
 * Wraps a Node.js socket. Always throws in the browser.
 * @throws Always.
 */
export function wrapSocket(..._args: unknown[]): NodeLowLevelConnection {
  throw unsupportedError();
}
