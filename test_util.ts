/**
 * Runtime-agnostic assertion helpers with the same signatures as the
 * `@std/assert` functions used previously, implemented on top of Node's
 * built-in `node:assert`. This keeps the test bodies unchanged.
 *
 * @module
 * @license MIT
 * @copyright 2026 Bernd Amend
 */
import nodeAssert from "node:assert/strict";
import net from "node:net";

/**
 * Returns a port that was just released by the OS. Tests use it to provoke a
 * connection failure without hard-coding a port that another process may own.
 */
export async function getClosedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Expected an IP address for the ephemeral port");
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return address.port;
}

/**
 * Node's assertion overloads reject `string | undefined` as the message, so
 * the message is only forwarded when it is actually set.
 */

/** Throws when `expression` is falsy. */
export function assert(
  expression: unknown,
  message?: string,
): asserts expression {
  if (message === undefined) {
    nodeAssert.ok(expression);
  } else {
    nodeAssert.ok(expression, message);
  }
}

/** Throws when `actual` and `expected` are not deeply equal. */
export function assertEquals(
  actual: unknown,
  expected: unknown,
  message?: string,
): void {
  if (message === undefined) {
    nodeAssert.deepEqual(actual, expected);
  } else {
    nodeAssert.deepEqual(actual, expected, message);
  }
}

/** Throws when `actual` and `expected` are deeply equal. */
export function assertNotEquals(
  actual: unknown,
  expected: unknown,
  message?: string,
): void {
  if (message === undefined) {
    nodeAssert.notDeepEqual(actual, expected);
  } else {
    nodeAssert.notDeepEqual(actual, expected, message);
  }
}

/** Throws when `actual` and `expected` are not strictly equal. */
export function assertStrictEquals(
  actual: unknown,
  expected: unknown,
  message?: string,
): void {
  if (message === undefined) {
    nodeAssert.strictEqual(actual, expected);
  } else {
    nodeAssert.strictEqual(actual, expected, message);
  }
}

/** Throws when `actual` does not contain `expected`. */
export function assertStringIncludes(
  actual: string,
  expected: string,
  message?: string,
): void {
  nodeAssert.ok(
    actual.includes(expected),
    message ?? `Expected "${actual}" to include "${expected}"`,
  );
}

/** Validates a caught error against the expected class and message. */
function checkError(
  error: unknown,
  ErrorClass?: new (...args: never[]) => Error,
  msgIncludes?: string,
  message?: string,
): void {
  if (ErrorClass !== undefined && !(error instanceof ErrorClass)) {
    nodeAssert.fail(
      message ??
        `Expected ${ErrorClass.name} but got ${errorDescription(error)}`,
    );
  }
  if (msgIncludes !== undefined) {
    const text = Error.isError(error) ? error.message : String(error);
    nodeAssert.ok(
      text.includes(msgIncludes),
      message ??
        `Expected error message to include "${msgIncludes}" but got "${text}"`,
    );
  }
}

function errorDescription(error: unknown): string {
  return Error.isError(error)
    ? `${error.name}: ${error.message}`
    : String(error);
}

/**
 * Throws unless `fn` throws an error that matches the expected class/message.
 * @returns The caught error.
 */
export function assertThrows(
  fn: () => unknown,
  ErrorClass?: new (...args: never[]) => Error,
  msgIncludes?: string,
  message?: string,
): Error {
  let threw = false;
  let error: unknown;
  try {
    fn();
  } catch (e) {
    threw = true;
    error = e;
  }
  if (!threw) {
    nodeAssert.fail(message ?? "Missing expected exception");
  }
  checkError(error, ErrorClass, msgIncludes, message);
  return error as Error;
}

/**
 * Throws unless `fn` rejects (or throws) an error that matches the expected
 * class/message.
 * @returns The caught error.
 */
export async function assertRejects(
  fn: () => unknown,
  ErrorClass?: new (...args: never[]) => Error,
  msgIncludes?: string,
  message?: string,
): Promise<Error> {
  let threw = false;
  let error: unknown;
  try {
    await fn();
  } catch (e) {
    threw = true;
    error = e;
  }
  if (!threw) {
    nodeAssert.fail(message ?? "Missing expected rejection");
  }
  checkError(error, ErrorClass, msgIncludes, message);
  return error as Error;
}
