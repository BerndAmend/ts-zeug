/**
 * Internal shared helper utilities (not part of the public API).
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */

export function toError(value: unknown): Error {
  if (Error.isError(value)) return value;
  try {
    return new Error(String(value), { cause: value });
  } catch {
    return new Error("Operation failed with a non-Error value", {
      cause: value,
    });
  }
}

export function abortReason(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  return reason !== undefined
    ? toError(reason)
    : new DOMException("Aborted", "AbortError");
}

const arrayBufferByteLengthDesc = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "byteLength",
);

const sharedArrayBufferByteLengthDesc = typeof SharedArrayBuffer !== "undefined"
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")
  : undefined;

/** Cross-realm, unspoofable ArrayBuffer check. */
export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (value instanceof ArrayBuffer) return true;
  if (
    arrayBufferByteLengthDesc?.get === undefined ||
    typeof value !== "object" ||
    value === null
  ) {
    return false;
  }
  try {
    arrayBufferByteLengthDesc.get.call(value);
    return true;
  } catch {
    return false;
  }
}

/** Cross-realm, unspoofable SharedArrayBuffer check. */
export function isSharedArrayBuffer(
  value: unknown,
): value is SharedArrayBuffer {
  if (
    typeof SharedArrayBuffer !== "undefined" &&
    value instanceof SharedArrayBuffer
  ) {
    return true;
  }
  if (
    sharedArrayBufferByteLengthDesc?.get === undefined ||
    typeof value !== "object" ||
    value === null
  ) {
    return false;
  }
  try {
    sharedArrayBufferByteLengthDesc.get.call(value);
    return true;
  } catch {
    return false;
  }
}
