/**
 * Helper utilities for binary data handling, readers, writers, and more.
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
export * from "./websocket.ts";
import {
  abortReason,
  isArrayBuffer,
  isSharedArrayBuffer,
  toError,
} from "./internal.ts";

/**
 * Error thrown by {@link deadline} when the timeout expires.
 * Extends `DOMException` with the name `"TimeoutError"` so it matches the
 * behavior of `@std/async`'s `deadline`.
 */
export class DeadlineError extends DOMException {
  constructor(message = "Deadline exceeded") {
    super(message, "TimeoutError");
  }
}

const noop = () => {
  // no-op
};

/**
 * Starts a timer that handles delays exceeding the 32-bit signed millisecond
 * limit (`0x7fffffff`) by chaining chunks. Positive `Infinity` never fires.
 * Returns a cancellation function.
 */
function startTimer(ms: number, onTimeout: () => void): () => void {
  if (!Number.isFinite(ms) && ms > 0) return noop;
  let remaining = Math.max(0, ms);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const arm = () => {
    const chunk = Math.min(remaining, 0x7fff_ffff);
    remaining -= chunk;
    timer = setTimeout(() => {
      timer = undefined;
      if (cancelled) return;
      if (remaining > 0) {
        arm();
        return;
      }
      onTimeout();
    }, chunk);
  };
  arm();
  return () => {
    cancelled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/**
 * Returns a promise that resolves after the given number of milliseconds.
 * @param ms - Delay in milliseconds
 * @param options - Optional abort signal that rejects the promise
 */
export function delay(
  ms: number,
  options?: { signal?: AbortSignal },
): Promise<void> {
  const signal = options?.signal;
  if (Number.isNaN(ms)) {
    return Promise.reject(new RangeError("Delay ms must not be NaN"));
  }
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelTimer();
      reject(abortReason(signal));
    };
    const cancelTimer = startTimer(ms, () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Resolves with the result of `promise`, or rejects with a
 * {@link DeadlineError} if it does not settle within `ms` milliseconds.
 * @param promise - The promise to wait for
 * @param ms - Timeout in milliseconds
 * @param options - Optional abort signal that rejects the promise
 */
export function deadline<T>(
  promise: Promise<T>,
  ms: number,
  options?: { signal?: AbortSignal },
): Promise<T> {
  const signal = options?.signal;
  if (Number.isNaN(ms)) {
    void promise.catch(() => undefined);
    return Promise.reject(new RangeError("Deadline ms must not be NaN"));
  }
  if (signal?.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  if (ms <= 0) {
    void promise.catch(() => undefined);
    return Promise.reject(new DeadlineError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      cancelTimer();
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelTimer();
      reject(abortReason(signal));
    };
    const cancelTimer = startTimer(ms, () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(new DeadlineError());
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toError(error));
      },
    );
  });
}

/**
 * Awaits `promise` but rejects when `signal` is aborted.
 * @param promise - The promise to wait for
 * @param signal - The abort signal
 */
export function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(toError(error));
      },
    );
  });
}

/**
 * Represents a buffer-like type that can be used for binary data operations.
 * Includes typed arrays, array buffers, and array-like objects.
 */
export type Buffer =
  | ArrayLike<number>
  | Uint8Array
  | ArrayBufferView
  | ArrayBuffer
  | SharedArrayBuffer;

/**
 * Error thrown when more data is expected but the buffer is empty.
 */
export class IncompleteDataError extends Error {
  constructor(message = "Not enough data in buffer") {
    super(message);
    this.name = "IncompleteDataError";
  }
}

/**
 * Symbol used for nominal/branded types.
 * @see {@link Branded}
 */
export const __brand: unique symbol = Symbol("__brand");

/**
 * A brand type that adds a unique type tag to a value.
 * @template B - The brand identifier type
 */
export type Brand<B> = { [__brand]: B };

/**
 * Creates a branded/nominal type by intersecting a base type with a brand.
 * Useful for creating distinct types that are structurally identical.
 * @template T - The base type to brand
 * @template B - The brand identifier type
 * @example
 * ```ts
 * type SomeBrandedType = Branded<string, "SomeBrandedType">;
 * type SomeOtherBrandedType = Branded<string, "SomeOtherBrandedType">;
 * // SomeBrandedType and SomeOtherBrandedType are now incompatible despite both being strings
 * ```
 */
export type Branded<T, B> = T & Brand<B>;

/**
 * Converts various buffer types to a Uint8Array.
 * For ArrayBufferView, this returns a view with the same underlying buffer.
 * For ArrayLike<number>, this creates a copy.
 * @param buffer - The input buffer to convert
 * @returns A Uint8Array representing the buffer contents
 */
export function intoUint8Array(buffer: Buffer): Uint8Array {
  if (buffer instanceof Uint8Array) {
    return buffer;
  } else if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } else if (isArrayBuffer(buffer) || isSharedArrayBuffer(buffer)) {
    return new Uint8Array(buffer);
  } else {
    return Uint8Array.from(buffer);
  }
}

/**
 * A branded string type representing a NanoID.
 * @see {@link nanoid}
 */
export type NanoID = Branded<string, "NanoID">;

const NANOID_ALPHABET =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-";

/**
 * Generates a cryptographically secure random string ID.
 * Based on the implementation from {@link https://github.com/ai/nanoid}.
 * @param t - The length of the ID to generate (default: 21)
 * @returns A random NanoID string
 * @example
 * ```ts
 * const id = nanoid(); // e.g. "V1StGXR8_Z5jdHi6B-myT"
 * const shortId = nanoid(10); // e.g. "IRFa-VaY2b"
 * ```
 */
export function nanoid(t = 21): NanoID {
  const bytes = crypto.getRandomValues(new Uint8Array(t));
  let result = "";
  for (const byte of bytes) {
    result += NANOID_ALPHABET.charAt(byte & 63);
  }
  return result as NanoID;
}

/**
 * Converts an array of bytes to a hexadecimal string.
 * @param arr - The byte array to convert
 * @returns A lowercase hexadecimal string representation
 * @example
 * ```ts
 * toHexString([0xde, 0xad, 0xbe, 0xef]); // "deadbeef"
 * ```
 */
export function toHexString(arr: ArrayLike<number> | Iterable<number>): string {
  if (arr instanceof Uint8Array) {
    return arr.toHex();
  }
  return Uint8Array.from(arr as ArrayLike<number>).toHex();
}

/**
 * A binary data reader that provides methods to read various data types from a buffer.
 * Supports reading integers (8/16/32/64 bit), floats, strings, and sub-readers.
 * Multi-byte reads use big-endian byte order by default.
 * Set {@link DataReader.littleEndian} (or pass littleEndian=true to the constructor)
 * to read values in little-endian byte order instead.
 */
export class DataReader {
  /**
   * Creates a new DataReader instance.
   * @param buffer - The source buffer (DataReader, ArrayBufferView, ArrayBuffer, or SharedArrayBuffer).
   * @param byteOffset - The offset in bytes from the start of the buffer.
   *                     If a DataReader is passed, the pos is ignored, use getDataReader() instead.
   * @param byteLength - The length in bytes to read from the buffer.
   * @param littleEndian - If true, multi-byte values are read in little-endian byte order (default: false, big-endian)
   */
  constructor(
    buffer: DataReader | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
    byteOffset?: number,
    byteLength?: number,
    littleEndian = false,
  ) {
    let sourceBytes: Uint8Array;
    let sourceView: DataView | undefined;
    let baseOffset = 0;
    let sourceLength: number;
    let isShared: boolean;

    if (buffer instanceof DataReader) {
      sourceBytes = buffer.#buffer;
      sourceView = buffer.#view;
      baseOffset = buffer.#byteOffset;
      sourceLength = buffer.byteLength;
      isShared = buffer.#isSharedBuffer;
    } else if (buffer instanceof Uint8Array) {
      sourceBytes = buffer;
      sourceLength = buffer.byteLength;
      isShared = isSharedArrayBuffer(buffer.buffer);
    } else if (ArrayBuffer.isView(buffer)) {
      sourceBytes = new Uint8Array(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength,
      );
      sourceLength = buffer.byteLength;
      isShared = isSharedArrayBuffer(buffer.buffer);
    } else if (isArrayBuffer(buffer)) {
      sourceBytes = new Uint8Array(buffer);
      sourceLength = buffer.byteLength;
      isShared = false;
    } else if (isSharedArrayBuffer(buffer)) {
      sourceBytes = new Uint8Array(buffer);
      sourceLength = buffer.byteLength;
      isShared = true;
    } else {
      throw new TypeError("DataReader requires a binary buffer");
    }

    this.littleEndian = littleEndian;
    byteOffset ??= 0;

    if (!Number.isInteger(byteOffset) || byteOffset < 0) {
      throw new Error(
        "byteOffset and byteLength must be non-negative integers",
      );
    }
    if (byteOffset > sourceLength) {
      throw new Error(
        `byteOffset (${byteOffset}) exceeds buffer length (${sourceLength})`,
      );
    }
    byteLength ??= sourceLength - byteOffset;
    if (!Number.isInteger(byteLength) || byteLength < 0) {
      throw new Error(
        "byteOffset and byteLength must be non-negative integers",
      );
    }
    if (byteOffset + byteLength > sourceLength) {
      throw new Error(
        `byteOffset (${byteOffset}) + byteLength (${byteLength}) exceeds buffer length (${sourceLength})`,
      );
    }

    this.#buffer = sourceBytes;
    this.#view = sourceView;
    this.#byteOffset = baseOffset + byteOffset;
    this.byteLength = byteLength;
    this.#isSharedBuffer = isShared;
  }

  /** Returns the number of bytes remaining to be read. */
  get remainingSize(): number {
    return this.byteLength - this.#pos;
  }

  /** Returns true if there is more data to read. */
  get hasMoreData(): boolean {
    return this.#pos < this.byteLength;
  }

  /**
   * Creates a new DataReader for a slice of the current buffer.
   * The littleEndian flag is inherited by the newly created DataReader.
   * @param byteLength - Number of bytes to include in the sub-reader
   * @returns A new DataReader for the specified slice
   * @throws If byteLength exceeds remaining buffer size
   */
  getDataReader(byteLength: number): DataReader {
    const pos = this.#getReadPosition(byteLength);
    return new DataReader(
      this,
      pos - this.#byteOffset,
      byteLength,
      this.littleEndian,
    );
  }

  /** Reads an unsigned 8-bit integer and advances the position. */
  getUint8(): number {
    return this.#buffer[this.#advance(1)] ?? 0;
  }

  /** Reads a signed 8-bit integer and advances the position. */
  getInt8(): number {
    return ((this.#buffer[this.#advance(1)] ?? 0) << 24) >> 24;
  }

  /** Reads an unsigned 16-bit integer (big-endian by default) and advances the position. */
  getUint16(): number {
    const pos = this.#advance(2);
    const buf = this.#buffer;
    if (this.littleEndian) {
      return (buf[pos] ?? 0) | ((buf[pos + 1] ?? 0) << 8);
    }
    return ((buf[pos] ?? 0) << 8) | (buf[pos + 1] ?? 0);
  }

  /** Reads a signed 16-bit integer (big-endian by default) and advances the position. */
  getInt16(): number {
    const pos = this.#advance(2);
    const buf = this.#buffer;
    const value = this.littleEndian
      ? (buf[pos] ?? 0) | ((buf[pos + 1] ?? 0) << 8)
      : ((buf[pos] ?? 0) << 8) | (buf[pos + 1] ?? 0);
    return (value << 16) >> 16;
  }

  /** Reads an unsigned 32-bit integer (big-endian by default) and advances the position. */
  getUint32(): number {
    return this.#readUint32At(this.#advance(4));
  }

  /** Reads a signed 32-bit integer (big-endian by default) and advances the position. */
  getInt32(): number {
    return this.#readInt32At(this.#advance(4));
  }

  /** Reads a 32-bit IEEE 754 floating point (big-endian by default) and advances the position. */
  getFloat32(): number {
    return this.#getView().getFloat32(this.#advance(4), this.littleEndian);
  }

  /** Reads a 64-bit IEEE 754 floating point (big-endian by default) and advances the position. */
  getFloat64(): number {
    return this.#getView().getFloat64(this.#advance(8), this.littleEndian);
  }

  /**
   * Reads an unsigned 64-bit integer as a JavaScript number.
   * @warning Values > Number.MAX_SAFE_INTEGER will lose precision. Use getBigUint64() for full precision.
   */
  getUint64(): number {
    const pos = this.#advance(8);
    if (this.littleEndian) {
      const low = this.#readUint32At(pos);
      const high = this.#readUint32At(pos + 4);
      return high * 0x1_0000_0000 + low;
    }
    const high = this.#readUint32At(pos);
    const low = this.#readUint32At(pos + 4);
    return high * 0x1_0000_0000 + low;
  }

  /**
   * Reads a signed 64-bit integer as a JavaScript number.
   * @warning Values outside safe integer range will lose precision. Use getBigInt64() for full precision.
   */
  getInt64(): number {
    const pos = this.#advance(8);
    if (this.littleEndian) {
      const low = this.#readUint32At(pos);
      const high = this.#readInt32At(pos + 4);
      return high * 0x1_0000_0000 + low;
    }
    const high = this.#readInt32At(pos);
    const low = this.#readUint32At(pos + 4);
    return high * 0x1_0000_0000 + low;
  }

  /** Reads an unsigned 64-bit integer as a BigInt (full precision). */
  getBigUint64(): bigint {
    return this.#getView().getBigUint64(this.#advance(8), this.littleEndian);
  }

  /** Reads a signed 64-bit integer as a BigInt (full precision). */
  getBigInt64(): bigint {
    return this.#getView().getBigInt64(this.#advance(8), this.littleEndian);
  }

  /**
   * Reads an unsigned 64-bit integer, returning a number if safe, otherwise a BigInt.
   * @returns A number if the value is <= Number.MAX_SAFE_INTEGER, otherwise a BigInt
   */
  getBigUintOrUint64(): number | bigint {
    const pos = this.#advance(8);
    const littleEndian = this.littleEndian;
    const high = this.#readUint32At(littleEndian ? pos + 4 : pos);
    // Checks if the value is a safe integer (<= 2 ** 53 - 1)
    // MAX_SAFE_INTEGER (2^53 - 1) has high 0x1FFFFF, which is < 0x200_000.
    // 2^53 (high 0x200_000) is unsafe.
    if (high < 0x200_000) {
      const low = this.#readUint32At(littleEndian ? pos : pos + 4);
      return high * 0x1_0000_0000 + low;
    }
    return this.#getView().getBigUint64(pos, littleEndian);
  }

  /**
   * Reads a signed 64-bit integer, returning a number if safe, otherwise a BigInt.
   * @returns A number if the value is within safe integer range, otherwise a BigInt
   */
  getBigIntOrInt64(): number | bigint {
    const pos = this.#advance(8);
    const littleEndian = this.littleEndian;
    const high = this.#readInt32At(littleEndian ? pos + 4 : pos);
    // Checks if the value is a safe integer
    // MAX_SAFE_INTEGER (high 0x1FFFFF) is < 0x200_000.
    // > -0x200_000 handles down to -(2^53 - 2^32).
    if (high > -0x200_000 && high < 0x200_000) {
      const low = this.#readUint32At(littleEndian ? pos : pos + 4);
      return high * 0x1_0000_0000 + low;
    }
    // MIN_SAFE_INTEGER is -(2^53 - 1). High is -0x200_000, Low is 1.
    // -2^53 (high -0x200_000, low 0) is unsafe.
    if (high === -0x200_000) {
      const low = this.#readUint32At(littleEndian ? pos : pos + 4);
      if (low !== 0) {
        return high * 0x1_0000_0000 + low;
      }
    }
    return this.#getView().getBigInt64(pos, littleEndian);
  }

  /**
   * Reads a slice of bytes as a Uint8Array (shares underlying buffer).
   * @param byteLength - Number of bytes to read
   * @returns A Uint8Array view of the buffer slice
   */
  getUint8Array(byteLength: number): Uint8Array {
    const pos = this.#getReadPosition(byteLength);
    return this.#buffer.subarray(pos, this.#byteOffset + this.#pos);
  }

  /**
   * Reads a UTF-8 encoded string.
   * @param byteLength - Number of bytes to read (not character count)
   * @returns The decoded string
   * @throws If the bytes are not valid UTF-8
   */
  getUTF8String(byteLength: number): string {
    if (byteLength === 0) return "";
    const pos = this.#getReadPosition(byteLength);
    const arr = this.#buffer.subarray(pos, pos + byteLength);
    try {
      const input = this.#isSharedBuffer ? arr.slice() : arr;
      return DataReader.textDecoder.decode(input);
    } catch (e) {
      this.#pos -= byteLength;
      throw e;
    }
  }

  /**
   * Returns a Uint8Array view of the entire buffer slice.
   * This method is useful for getting the full data read by this DataReader.
   * Note that this does not modify the position of the DataReader.
   * @returns A Uint8Array representing the entire buffer from byteOffset to byteOffset + byteLength
   */
  asUint8Array(): Uint8Array {
    return this.#buffer.subarray(
      this.#byteOffset,
      this.#byteOffset + this.byteLength,
    );
  }

  /** Current read position within the buffer. */
  get pos(): number {
    return this.#pos;
  }

  /**
   * Sets the read position.
   * @throws If value is outside the integer range from 0 to byteLength
   */
  set pos(value: number) {
    if (!Number.isInteger(value) || value < 0 || value > this.byteLength) {
      throw new Error(
        `pos (${value}) must be an integer between 0 and ${this.byteLength}`,
      );
    }
    this.#pos = value;
  }

  #getView(): DataView {
    return (this.#view ??= new DataView(
      this.#buffer.buffer,
      this.#buffer.byteOffset,
      this.#buffer.byteLength,
    ));
  }

  #readInt32At(pos: number): number {
    const buf = this.#buffer;
    if (this.littleEndian) {
      return (
        (buf[pos] ?? 0) |
        ((buf[pos + 1] ?? 0) << 8) |
        ((buf[pos + 2] ?? 0) << 16) |
        ((buf[pos + 3] ?? 0) << 24)
      );
    }
    return (
      ((buf[pos] ?? 0) << 24) |
      ((buf[pos + 1] ?? 0) << 16) |
      ((buf[pos + 2] ?? 0) << 8) |
      (buf[pos + 3] ?? 0)
    );
  }

  #readUint32At(pos: number): number {
    return this.#readInt32At(pos) >>> 0;
  }

  #advance(byteLength: number): number {
    if (this.#pos + byteLength > this.byteLength) {
      throw new IncompleteDataError(
        `length (${byteLength}) exceeds the remaining size of the buffer (${
          this.byteLength - this.#pos
        })`,
      );
    }
    const pos = this.#pos;
    this.#pos += byteLength;
    return this.#byteOffset + pos;
  }

  #getReadPosition(byteLength: number): number {
    if (!Number.isInteger(byteLength) || byteLength < 0) {
      throw new RangeError("Read length must be a non-negative integer");
    }
    return this.#advance(byteLength);
  }

  #pos = 0;
  /** If true, multi-byte values are read in little-endian byte order (default: false, big-endian). */
  littleEndian: boolean;
  /** The total length of the readable buffer in bytes. */
  readonly byteLength: number;
  #byteOffset: number;
  #isSharedBuffer: boolean;
  /**
   * If a DataReader is created from another DataReader, this will be the original buffer.
   * If a DataReader is created from a Uint8Array, this will be the same input Uint8Array.
   * This member is private to ensure that only the data within the range from byteOffset
   * to byteOffset + byteLength is accessed.
   */
  #buffer: Uint8Array;
  /**
   * Lazily created DataView over {@link #buffer}.
   * If a DataReader is created from another DataReader that already allocated a DataView,
   * this reuses the parent's DataView.
   * This member is private to ensure that only the data within the range from byteOffset
   * to byteOffset + byteLength is accessed.
   */
  #view?: DataView;
  /**
   * A TextDecoder instance for UTF-8 string decoding.
   * This is a static property to avoid creating a new instance for every DataReader.
   */
  static textDecoder: TextDecoder = /* @__PURE__ */ new TextDecoder("utf-8", {
    // Reject ill-formed UTF-8 (MQTT strings and MessagePack `str` payloads must
    // be well-formed). Use a non-fatal decoder explicitly when replacement
    // characters are desired.
    fatal: true,
    // Keep a leading BOM: MQTT strings/byte payloads must round-trip unchanged.
    ignoreBOM: true,
  });
}

/**
 * A binary data writer that provides methods to write various data types to a buffer.
 * Supports writing integers (8/16/32/64 bit), floats, and byte arrays.
 * Multi-byte writes use big-endian byte order by default.
 * Set {@link DataWriter.littleEndian} (or pass littleEndian=true to the constructor)
 * to write values in little-endian byte order instead.
 */
export class DataWriter {
  /**
   * Creates a new DataWriter.
   * @param options.bufferSize - Initial buffer size in bytes
   * @param options.automaticallyExtendBuffer - If true, buffer grows automatically when needed (default: false)
   * @param options.littleEndian - If true, multi-byte values are written in little-endian byte order (default: false, big-endian)
   */
  constructor(options: {
    bufferSize: number;
    automaticallyExtendBuffer?: boolean;
    littleEndian?: boolean;
  }) {
    if (!Number.isInteger(options.bufferSize) || options.bufferSize < 0) {
      throw new RangeError(
        `bufferSize (${options.bufferSize}) must be a non-negative integer`,
      );
    }
    const buffer = new ArrayBuffer(options.bufferSize);
    this.view = new DataView(buffer);
    this.bytes = new Uint8Array(buffer);
    this.automaticallyExtendBuffer = options.automaticallyExtendBuffer ?? false;
    this.littleEndian = options.littleEndian ?? false;
  }

  /** Resets the write position to the beginning of the buffer. */
  reset() {
    this.pos = 0;
  }

  /**
   * Returns a view of the written data (shares underlying buffer).
   * @param begin - Start offset (default: 0)
   * @param end - End offset (default: current position)
   */
  getBufferView(begin?: number, end?: number): Uint8Array {
    const view = this.bytes.subarray(0, this.pos);
    return begin === undefined && end === undefined
      ? view
      : view.subarray(begin, end);
  }

  /**
   * Returns a copy of the written data.
   * @param begin - Start offset (default: 0)
   * @param end - End offset (default: current position)
   */
  getCopy(begin?: number, end?: number): Uint8Array {
    if (begin === undefined && end === undefined) {
      return this.bytes.slice(0, this.pos);
    }
    return this.bytes.subarray(0, this.pos).slice(begin, end);
  }

  /**
   * Ensures the buffer has enough space for the specified number of additional bytes.
   * If automaticallyExtendBuffer is false, this is a no-op (writes may fail).
   * @param appendLength - Number of bytes to be written
   */
  ensureBufferSize(appendLength: number): void {
    if (!this.automaticallyExtendBuffer) {
      return;
    }
    const requiredSize = this.pos + appendLength;

    if (this.bytes.byteLength < requiredSize) {
      this.#resizeBuffer(Math.max(this.bytes.byteLength * 2, requiredSize));
    }
  }

  #resizeBuffer(newSize: number): void {
    const oldBytes = this.bytes;
    const buf = oldBytes.buffer;

    if (
      this.pos > 0 &&
      !isSharedArrayBuffer(buf) &&
      oldBytes.byteOffset === 0 &&
      oldBytes.byteLength === buf.byteLength &&
      typeof (buf as { transfer?: unknown }).transfer === "function"
    ) {
      const buffer = buf.transfer(newSize);
      this.view = new DataView(buffer);
      this.bytes = new Uint8Array(buffer);
      return;
    }

    const buffer = new ArrayBuffer(newSize);
    this.view = new DataView(buffer);
    this.bytes = new Uint8Array(buffer);

    if (this.pos > 0) {
      this.bytes.set(oldBytes.subarray(0, this.pos));
    }
  }

  #reserve(byteLength: number): number {
    const pos = this.pos;
    const end = pos + byteLength;
    if (!(pos >= 0 && end <= this.bytes.byteLength)) {
      if (!this.automaticallyExtendBuffer || pos < 0 || !Number.isFinite(end)) {
        throw new RangeError("Offset is outside the bounds of the DataView");
      }
      this.#resizeBuffer(Math.max(this.bytes.byteLength * 2, end));
    }
    return pos;
  }

  /** Writes an unsigned 8-bit integer. */
  addUint8(value: number) {
    const pos = this.#reserve(1);
    this.bytes[pos] = value;
    this.pos = pos + 1;
  }

  /** Writes a signed 8-bit integer. */
  addInt8(value: number) {
    const pos = this.#reserve(1);
    this.bytes[pos] = value;
    this.pos = pos + 1;
  }

  /** Writes an unsigned 16-bit integer (big-endian by default). */
  addUint16(value: number) {
    const pos = this.#reserve(2);
    const bytes = this.bytes;
    if (this.littleEndian) {
      bytes[pos] = value;
      bytes[pos + 1] = value >>> 8;
    } else {
      bytes[pos] = value >>> 8;
      bytes[pos + 1] = value;
    }
    this.pos = pos + 2;
  }

  /** Writes a signed 16-bit integer (big-endian by default). */
  addInt16(value: number) {
    const pos = this.#reserve(2);
    const bytes = this.bytes;
    if (this.littleEndian) {
      bytes[pos] = value;
      bytes[pos + 1] = value >>> 8;
    } else {
      bytes[pos] = value >>> 8;
      bytes[pos + 1] = value;
    }
    this.pos = pos + 2;
  }

  /** Writes an unsigned 32-bit integer (big-endian by default). */
  addUint32(value: number) {
    const pos = this.#reserve(4);
    const bytes = this.bytes;
    if (this.littleEndian) {
      bytes[pos] = value;
      bytes[pos + 1] = value >>> 8;
      bytes[pos + 2] = value >>> 16;
      bytes[pos + 3] = value >>> 24;
    } else {
      bytes[pos] = value >>> 24;
      bytes[pos + 1] = value >>> 16;
      bytes[pos + 2] = value >>> 8;
      bytes[pos + 3] = value;
    }
    this.pos = pos + 4;
  }

  /** Writes a signed 32-bit integer (big-endian by default). */
  addInt32(value: number) {
    const pos = this.#reserve(4);
    const bytes = this.bytes;
    if (this.littleEndian) {
      bytes[pos] = value;
      bytes[pos + 1] = value >>> 8;
      bytes[pos + 2] = value >>> 16;
      bytes[pos + 3] = value >>> 24;
    } else {
      bytes[pos] = value >>> 24;
      bytes[pos + 1] = value >>> 16;
      bytes[pos + 2] = value >>> 8;
      bytes[pos + 3] = value;
    }
    this.pos = pos + 4;
  }

  /** Writes a 32-bit IEEE 754 floating point (big-endian by default). */
  addFloat32(value: number) {
    this.ensureBufferSize(4);
    this.view.setFloat32(this.pos, value, this.littleEndian);
    this.pos += 4;
  }

  /** Writes a 64-bit IEEE 754 floating point (big-endian by default). */
  addFloat64(value: number) {
    this.ensureBufferSize(8);
    this.view.setFloat64(this.pos, value, this.littleEndian);
    this.pos += 8;
  }

  /**
   * Writes an unsigned 64-bit integer from a JavaScript number.
   * @throws {RangeError} If value is negative or not a safe integer. Use addBigUint64 for larger values.
   */
  addUint64(value: number) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(
        `addUint64 expects a non-negative safe integer, got ${value}; use addBigUint64 for larger values`,
      );
    }
    this.ensureBufferSize(8);
    if (this.pos < 0 || this.pos + 8 > this.view.byteLength) {
      throw new RangeError("Offset is outside the bounds of the DataView");
    }
    const high = Math.floor(value / 0x1_0000_0000);
    const low = value | 0;
    if (this.littleEndian) {
      this.view.setUint32(this.pos, low, true);
      this.view.setUint32(this.pos + 4, high, true);
    } else {
      this.view.setUint32(this.pos, high);
      this.view.setUint32(this.pos + 4, low);
    }
    this.pos += 8;
  }

  /**
   * Writes a signed 64-bit integer from a JavaScript number.
   * @throws {RangeError} If value is outside the safe integer range. Use addBigInt64 for larger values.
   */
  addInt64(value: number) {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(
        `addInt64 expects a safe integer, got ${value}; use addBigInt64 for larger values`,
      );
    }
    this.ensureBufferSize(8);
    if (this.pos < 0 || this.pos + 8 > this.view.byteLength) {
      throw new RangeError("Offset is outside the bounds of the DataView");
    }
    const high = Math.floor(value / 0x1_0000_0000);
    const low = value | 0;
    if (this.littleEndian) {
      this.view.setUint32(this.pos, low, true);
      this.view.setInt32(this.pos + 4, high, true);
    } else {
      this.view.setInt32(this.pos, high);
      this.view.setUint32(this.pos + 4, low);
    }
    this.pos += 8;
  }

  /** Writes an unsigned 64-bit integer from a BigInt. */
  addBigUint64(value: bigint) {
    this.ensureBufferSize(8);
    this.view.setBigUint64(this.pos, value, this.littleEndian);
    this.pos += 8;
  }

  /** Writes a signed 64-bit integer from a BigInt. */
  addBigInt64(value: bigint) {
    this.ensureBufferSize(8);
    this.view.setBigInt64(this.pos, value, this.littleEndian);
    this.pos += 8;
  }

  /**
   * Writes an array of bytes to the buffer.
   * @param values - Array-like object containing byte values (0-255)
   */
  addArray(values: ArrayLike<number>) {
    const size = values.length;
    if (
      this.automaticallyExtendBuffer &&
      this.pos + size > this.bytes.byteLength
    ) {
      // Snapshot if `values` views this writer's buffer before `transfer()` detaches it.
      const source =
        ArrayBuffer.isView(values) && values.buffer === this.bytes.buffer
          ? values instanceof Uint8Array
            ? values.slice()
            : Array.from(values)
          : values;
      this.ensureBufferSize(size);
      this.bytes.set(source, this.pos);
      this.pos += size;
      return;
    }
    this.ensureBufferSize(size);
    this.bytes.set(values, this.pos);
    this.pos += size;
  }

  /** Current write position in the buffer. */
  pos = 0;
  /** If true, multi-byte values are written in little-endian byte order (default: false, big-endian). */
  littleEndian = false;
  /** Internal DataView for typed access to the buffer. */
  protected view: DataView;
  /** Internal byte array backing the buffer. */
  protected bytes: Uint8Array;
  /** Whether the buffer should grow automatically when capacity is exceeded. */
  protected automaticallyExtendBuffer: boolean;
}
