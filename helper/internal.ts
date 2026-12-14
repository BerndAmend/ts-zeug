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

const sharedArrayBufferByteLengthDesc =
  typeof SharedArrayBuffer !== "undefined"
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")
    : undefined;

function hasBrandGetter(
  desc: PropertyDescriptor | undefined,
  value: unknown,
): boolean {
  if (
    desc?.get === undefined ||
    typeof value !== "object" ||
    value === null ||
    ArrayBuffer.isView(value)
  ) {
    return false;
  }
  try {
    desc.get.call(value);
    return true;
  } catch {
    return false;
  }
}

/** Cross-realm, unspoofable ArrayBuffer check. */
export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (value instanceof ArrayBuffer) return true;
  if (
    sharedArrayBufferByteLengthDesc !== undefined &&
    value instanceof SharedArrayBuffer
  ) {
    return false;
  }
  return hasBrandGetter(arrayBufferByteLengthDesc, value);
}

/** Cross-realm, unspoofable SharedArrayBuffer check. */
export function isSharedArrayBuffer(
  value: unknown,
): value is SharedArrayBuffer {
  if (sharedArrayBufferByteLengthDesc === undefined) return false;
  if (value instanceof SharedArrayBuffer) return true;
  if (value instanceof ArrayBuffer) return false;
  return hasBrandGetter(sharedArrayBufferByteLengthDesc, value);
}

/**
 * Computes the UTF-8 byte length of a string without allocating an encoded
 * buffer. Unpaired surrogates are counted as 3 bytes (matching TextEncoder's
 * U+FFFD replacement).
 */
export function utf8ByteLength(input: string): number {
  let bytes = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
