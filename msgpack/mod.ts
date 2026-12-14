/**
 * MessagePack serialization and deserialization implementation.
 * @see {@link https://github.com/msgpack/msgpack/blob/master/spec.md}
 *
 * @module
 * @license MIT
 * @copyright 2023-2026 Bernd Amend
 */
import {
  DataReader,
  IncompleteDataError,
  intoUint8Array,
} from "../helper/mod.ts";
import { isArrayBuffer, isSharedArrayBuffer } from "../helper/internal.ts";

const Formats = {
  positive_fixint_end: 0x7f,

  fixmap_start: 0x80,
  fixmap_end: 0x8f,

  fixarray_start: 0x90,
  fixarray_end: 0x9f,

  fixstr_start: 0xa0,
  fixstr_end: 0xbf,

  nil: 0xc0,
  never_used: 0xc1,
  boolean_false: 0xc2,
  boolean_true: 0xc3,
  bin_8: 0xc4,
  bin_16: 0xc5,
  bin_32: 0xc6,
  ext_8: 0xc7,
  ext_16: 0xc8,
  ext_32: 0xc9,
  float_32: 0xca,
  float_64: 0xcb,
  uint_8: 0xcc,
  uint_16: 0xcd,
  uint_32: 0xce,
  uint_64: 0xcf,
  int_8: 0xd0,
  int_16: 0xd1,
  int_32: 0xd2,
  int_64: 0xd3,
  fixext_1: 0xd4,
  fixext_2: 0xd5,
  fixext_4: 0xd6,
  fixext_8: 0xd7,
  fixext_16: 0xd8,
  str_8: 0xd9,
  str_16: 0xda,
  str_32: 0xdb,
  array_16: 0xdc,
  array_32: 0xdd,
  map_16: 0xde,
  map_32: 0xdf,

  negative_fixint_start: 0xe0,
} as const;

const Extensions = {
  TimeStamp: -1,
} as const;

const MAX_DATE_MS = 8_640_000_000_000_000n;
const TIMESTAMP64_MAX_SEC = 0x4_0000_0000 - 1; // 34-bit unsigned int
const MIN_INT64 = -(2n ** 63n);
const MAX_UINT64 = 2n ** 64n - 1n;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const DEFAULT_SERIALIZER_BUFFER_SIZE = 2048;
const MAX_REUSABLE_SERIALIZER_BUFFER_SIZE = 64 * 1024;
// Linear cycle scan beats Set hashing for shallow object trees.
const CYCLE_STACK_MAX_LINEAR = 16;
// Safety cap for exact pre-allocation when maxMessageSize is 0 (unlimited).
const MAX_UNBOUNDED_PREALLOC = 64 * 1024 * 1024;

const EMPTY_UINT8 = /* @__PURE__ */ new Uint8Array(0);
const textEncoder = /* @__PURE__ */ new TextEncoder();

/** Default maximum container nesting accepted by {@link deserialize}. */
export const DEFAULT_MAX_DEPTH = 512;
/** Default cap for a single buffered message in {@link DeserializerStream}. */
export const DEFAULT_MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

/** Options for {@link Serializer.add} and {@link serialize}. */
export type SerializeOptions = {
  /**
   * Serialize all TypedArrays (not only `Uint8Array`) as MessagePack binary
   * (`bin`) instead of arrays of numbers (default: false).
   */
  transferTypedArraysAsBinary?: boolean;
  /**
   * Encode non-integer numbers as 32-bit floats (`float 32`) instead of
   * 64-bit floats (`float 64`). Safe integers are encoded as MessagePack
   * integers, and integers outside the safe integer range use `float 64` to
   * avoid precision loss (default: false).
   */
  serializeNumbersAsFloats?: boolean;
};

/**
 * Strategy for decoding MessagePack maps in {@link deserialize}:
 * - `"object"`: Decode maps with `string` or `number` keys to plain objects
 *   (last value wins on duplicate keys); reject other key types.
 * - `"auto"`: Decode maps with `string` or `number` keys to plain objects;
 *   fall back to `Map` when any key has another type.
 * - `"map"`: Always decode maps to `Map` instances.
 */
export type DeserializeMapMode = "object" | "auto" | "map";

/** Options for {@link deserialize}. */
export type DeserializeOptions = {
  /**
   * Maximum array/map nesting depth. Deeper input is rejected instead of
   * overflowing the stack (default: {@link DEFAULT_MAX_DEPTH}). `0` allows no
   * containers at all.
   */
  maxDepth?: number;
  /**
   * Controls how MessagePack maps are decoded (default: `"object"`).
   * See {@link DeserializeMapMode}.
   */
  mapMode?: DeserializeMapMode;
};

/** Options for {@link DeserializerStream}. */
export type DeserializerStreamOptions = {
  /** Passed through to {@link deserialize}. */
  maxDepth?: number;
  /** Passed through to {@link deserialize}. */
  mapMode?: DeserializeMapMode;
  /**
   * Maximum size in bytes of a single MessagePack message (default:
   * {@link DEFAULT_MAX_MESSAGE_SIZE}, `0` = unlimited).
   */
  maxMessageSize?: number;
};

const NumericLimits = {
  negative_fixint_min: -0x20,
  int_8_min: -0x80,
  int_16_min: -0x8000,
  int_32_min: -0x80000000,

  positive_fixint_max: Formats.positive_fixint_end,
  uint_8_max: 0x100 - 1,
  uint_16_max: 0x10000 - 1,
  uint_32_max: 0x100000000 - 1,
} as const;

/**
 * A MessagePack serializer for encoding JavaScript values into binary format.
 * Supports all MessagePack types including integers, floats, strings, binary data,
 * arrays, maps, and timestamps.
 *
 * @example
 * ```ts
 * const serializer = new Serializer();
 * serializer.addString("hello");
 * serializer.addInt(42);
 * const data = serializer.getBufferView();
 * ```
 */
export class Serializer {
  /**
   * Creates a new Serializer instance.
   * @param options - Configuration options
   * @param options.bufferSize - Initial buffer size in bytes (default: 2048)
   * @param options.automaticallyExtendBuffer - Whether to grow buffer automatically (default: true)
   */
  constructor(options?: {
    bufferSize?: number;
    automaticallyExtendBuffer?: boolean;
  }) {
    const bufferSize = options?.bufferSize ?? DEFAULT_SERIALIZER_BUFFER_SIZE;
    if (!Number.isInteger(bufferSize) || bufferSize < 0) {
      throw new RangeError(
        `bufferSize (${bufferSize}) must be a non-negative integer`,
      );
    }
    this.#bytes = new Uint8Array(new ArrayBuffer(bufferSize));
    this.#automaticallyExtendBuffer =
      options?.automaticallyExtendBuffer ?? true;
  }

  /**
   * Returns a view of the serialized data buffer.
   * The returned `Uint8Array` aliases the serializer's internal buffer; it is
   * overwritten by subsequent writes or {@link reset} calls, and retains the
   * entire backing `ArrayBuffer`. Use {@link getCopy} if you need an
   * independent, right-sized copy.
   * @returns A Uint8Array view of the written data
   */
  getBufferView(): Uint8Array {
    return this.#bytes.subarray(0, this.#pos);
  }

  /**
   * Returns an independent, right-sized copy of the serialized data.
   * @returns A new Uint8Array containing the written data
   */
  getCopy(): Uint8Array {
    return this.#bytes.slice(0, this.#pos);
  }

  /**
   * Resets the serializer to write from the beginning of the buffer.
   */
  reset() {
    this.#pos = 0;
    this.#stack.length = 0;
    this.#seen = undefined;
  }

  #ensure(appendLength: number): void {
    const requiredSize = this.#pos + appendLength;
    if (this.#bytes.byteLength >= requiredSize) {
      return;
    }
    if (!this.#automaticallyExtendBuffer) {
      throw new RangeError(
        `Buffer overflow: required ${requiredSize} bytes, capacity is ${this.#bytes.byteLength}`,
      );
    }
    const newSize = Math.max(this.#bytes.byteLength * 2, requiredSize);
    const oldBuffer = this.#bytes.buffer;
    if (typeof (oldBuffer as { transfer?: unknown }).transfer === "function") {
      this.#bytes = new Uint8Array(oldBuffer.transfer(newSize));
    } else {
      const oldBytes = this.#bytes;
      const next = new Uint8Array(new ArrayBuffer(newSize));
      if (this.#pos > 0) {
        next.set(oldBytes.subarray(0, this.#pos));
      }
      this.#bytes = next;
    }
    this.#view = undefined;
  }

  #getView(): DataView {
    return (this.#view ??= new DataView(this.#bytes.buffer));
  }

  /** Adds a nil (null/undefined) value to the buffer. */
  addNil() {
    this.#ensure(1);
    this.#bytes[this.#pos++] = Formats.nil;
  }

  /**
   * Adds a boolean value to the buffer.
   * @param value - The boolean to serialize
   */
  addBoolean(value: boolean) {
    this.#ensure(1);
    this.#bytes[this.#pos++] = value
      ? Formats.boolean_true
      : Formats.boolean_false;
  }

  /**
   * Adds an integer to the buffer using the smallest format that fits.
   * Supports values from Number.MIN_SAFE_INTEGER to Number.MAX_SAFE_INTEGER.
   * @param num - The integer to serialize
   */
  addInt(num: number) {
    if (!Number.isSafeInteger(num)) {
      throw new Error(
        `addInt expects a safe integer, but got ${num}; use addBigInt for larger values`,
      );
    }
    this.#addSafeInt(num);
  }

  #addSafeInt(num: number) {
    if (num >= 0) {
      if (num <= NumericLimits.positive_fixint_max) {
        this.#ensure(1);
        this.#bytes[this.#pos++] = num; // Formats.positive_fixint
      } else if (num <= NumericLimits.uint_8_max) {
        this.#ensure(2);
        const p = this.#pos;
        const b = this.#bytes;
        b[p] = Formats.uint_8;
        b[p + 1] = num;
        this.#pos = p + 2;
      } else if (num <= NumericLimits.uint_16_max) {
        this.#ensure(3);
        const p = this.#pos;
        const b = this.#bytes;
        b[p] = Formats.uint_16;
        b[p + 1] = num >>> 8;
        b[p + 2] = num;
        this.#pos = p + 3;
      } else if (num <= NumericLimits.uint_32_max) {
        this.#ensure(5);
        const p = this.#pos;
        const b = this.#bytes;
        b[p] = Formats.uint_32;
        b[p + 1] = num >>> 24;
        b[p + 2] = num >>> 16;
        b[p + 3] = num >>> 8;
        b[p + 4] = num;
        this.#pos = p + 5;
      } else {
        this.#ensure(9);
        const p = this.#pos;
        const b = this.#bytes;
        const high = Math.floor(num / 0x1_0000_0000);
        const low = num >>> 0;
        b[p] = Formats.uint_64;
        b[p + 1] = high >>> 24;
        b[p + 2] = high >>> 16;
        b[p + 3] = high >>> 8;
        b[p + 4] = high;
        b[p + 5] = low >>> 24;
        b[p + 6] = low >>> 16;
        b[p + 7] = low >>> 8;
        b[p + 8] = low;
        this.#pos = p + 9;
      }
    } else if (num >= NumericLimits.negative_fixint_min) {
      this.#ensure(1);
      this.#bytes[this.#pos++] = num & 0xff;
    } else if (num >= NumericLimits.int_8_min) {
      this.#ensure(2);
      const p = this.#pos;
      const b = this.#bytes;
      b[p] = Formats.int_8;
      b[p + 1] = num;
      this.#pos = p + 2;
    } else if (num >= NumericLimits.int_16_min) {
      this.#ensure(3);
      const p = this.#pos;
      const b = this.#bytes;
      b[p] = Formats.int_16;
      b[p + 1] = num >> 8;
      b[p + 2] = num;
      this.#pos = p + 3;
    } else if (num >= NumericLimits.int_32_min) {
      this.#ensure(5);
      const p = this.#pos;
      const b = this.#bytes;
      b[p] = Formats.int_32;
      b[p + 1] = num >> 24;
      b[p + 2] = num >> 16;
      b[p + 3] = num >> 8;
      b[p + 4] = num;
      this.#pos = p + 5;
    } else {
      this.#ensure(9);
      const p = this.#pos;
      const b = this.#bytes;
      const high = Math.floor(num / 0x1_0000_0000);
      const low = num >>> 0;
      b[p] = Formats.int_64;
      b[p + 1] = high >> 24;
      b[p + 2] = high >> 16;
      b[p + 3] = high >> 8;
      b[p + 4] = high;
      b[p + 5] = low >>> 24;
      b[p + 6] = low >>> 16;
      b[p + 7] = low >>> 8;
      b[p + 8] = low;
      this.#pos = p + 9;
    }
  }

  /**
   * Adds a BigInt to the buffer.
   * Values within safe integer range are serialized efficiently as regular integers.
   * @param num - The BigInt to serialize
   */
  addBigInt(num: bigint) {
    if (num < MIN_INT64 || num > MAX_UINT64) {
      throw new Error(
        `BigInt value ${num} is outside the MessagePack 64-bit range`,
      );
    }
    if (num >= MIN_SAFE_BIGINT && num <= MAX_SAFE_BIGINT) {
      this.#addSafeInt(Number(num));
    } else if (num >= 0n) {
      this.#ensure(9);
      const p = this.#pos;
      this.#bytes[p] = Formats.uint_64;
      this.#getView().setBigUint64(p + 1, num);
      this.#pos = p + 9;
    } else {
      this.#ensure(9);
      const p = this.#pos;
      this.#bytes[p] = Formats.int_64;
      this.#getView().setBigInt64(p + 1, num);
      this.#pos = p + 9;
    }
  }

  /**
   * Adds a 32-bit float (`float 32`) to the buffer.
   * Safe integers are serialized as integers for efficiency.
   * @param num - The number to serialize
   */
  addFloat32(num: number): void {
    if (Number.isSafeInteger(num)) {
      this.#addSafeInt(num);
      return;
    }
    this.#ensure(5);
    const p = this.#pos;
    this.#bytes[p] = Formats.float_32;
    this.#getView().setFloat32(p + 1, num);
    this.#pos = p + 5;
  }

  /**
   * Adds a 64-bit float (`float 64`) to the buffer.
   * Safe integers are serialized as integers for efficiency.
   * @param num - The number to serialize
   */
  addFloat64(num: number): void {
    if (Number.isSafeInteger(num)) {
      this.#addSafeInt(num);
      return;
    }
    this.#ensure(9);
    const p = this.#pos;
    this.#bytes[p] = Formats.float_64;
    this.#getView().setFloat64(p + 1, num);
    this.#pos = p + 9;
  }

  /**
   * Adds a UTF-8 string to the buffer.
   * @param str - The string to serialize
   * @throws If string length exceeds MessagePack limit (2^32 - 1 bytes)
   */
  addString(str: string) {
    const len = str.length;
    if (len === 0) {
      this.#ensure(1);
      this.#bytes[this.#pos++] = Formats.fixstr_start;
      return;
    }
    if (len > NumericLimits.uint_32_max) {
      throw new Error(`string length exceeds the limit of msgpack: ${len}`);
    }

    // Direct UTF-8 encoding via TextEncoder.encodeInto().
    // Every UTF-16 code unit expands to [1, 3] UTF-8 bytes (surrogate pairs are
    // 2 units -> 4 bytes), so `len <= written <= len * 3`.
    const maxBytes = len * 3;
    const initialHeaderLen =
      len < 32
        ? 1
        : len <= NumericLimits.uint_8_max
          ? 2
          : len <= NumericLimits.uint_16_max
            ? 3
            : 5;
    const maxHeaderLen =
      maxBytes < 32
        ? 1
        : maxBytes <= NumericLimits.uint_8_max
          ? 2
          : maxBytes <= NumericLimits.uint_16_max
            ? 3
            : 5;

    const startPos = this.#pos;
    // Fixed-size buffers may be large enough for the actual UTF-8 output even
    // when smaller than the 3x worst case; fall back to exact sizing only then.
    if (
      !this.#automaticallyExtendBuffer &&
      startPos + maxHeaderLen + maxBytes > this.#bytes.byteLength
    ) {
      const encoded = textEncoder.encode(str);
      const written = encoded.byteLength;
      if (written > NumericLimits.uint_32_max) {
        throw new Error(
          `string length exceeds the limit of msgpack: ${written}`,
        );
      }
      const headerLen =
        written < 32
          ? 1
          : written <= NumericLimits.uint_8_max
            ? 2
            : written <= NumericLimits.uint_16_max
              ? 3
              : 5;
      this.#ensure(headerLen + written);
      this.#writeStringHeader(startPos, written);
      this.#bytes.set(encoded, startPos + headerLen);
      this.#pos = startPos + headerLen + written;
      return;
    }

    this.#ensure(maxHeaderLen + maxBytes);
    const bytes = this.#bytes;
    const dataStart = startPos + initialHeaderLen;
    const { written } = textEncoder.encodeInto(str, bytes.subarray(dataStart));
    if (written > NumericLimits.uint_32_max) {
      throw new Error(`string length exceeds the limit of msgpack: ${written}`);
    }

    const actualHeaderLen =
      written < 32
        ? 1
        : written <= NumericLimits.uint_8_max
          ? 2
          : written <= NumericLimits.uint_16_max
            ? 3
            : 5;

    if (actualHeaderLen !== initialHeaderLen) {
      bytes.copyWithin(
        startPos + actualHeaderLen,
        dataStart,
        dataStart + written,
      );
    }
    this.#writeStringHeader(startPos, written);
    this.#pos = startPos + actualHeaderLen + written;
  }

  #writeStringHeader(pos: number, byteLength: number): void {
    const b = this.#bytes;
    if (byteLength < 32) {
      b[pos] = Formats.fixstr_start | byteLength;
    } else if (byteLength <= NumericLimits.uint_8_max) {
      b[pos] = Formats.str_8;
      b[pos + 1] = byteLength;
    } else if (byteLength <= NumericLimits.uint_16_max) {
      b[pos] = Formats.str_16;
      b[pos + 1] = byteLength >>> 8;
      b[pos + 2] = byteLength;
    } else {
      b[pos] = Formats.str_32;
      b[pos + 1] = byteLength >>> 24;
      b[pos + 2] = byteLength >>> 16;
      b[pos + 3] = byteLength >>> 8;
      b[pos + 4] = byteLength;
    }
  }

  /**
   * Adds binary data to the buffer.
   * @param array - The binary data to serialize
   * @throws If data length exceeds MessagePack limit (2^32 - 1 bytes)
   */
  addBinary(array: ArrayBufferView | ArrayBuffer | SharedArrayBuffer) {
    let data = intoUint8Array(array);
    const len = data.byteLength;
    if (len > NumericLimits.uint_32_max) {
      throw new Error(`binary length exceeds the limit of msgpack: ${len}`);
    }
    // Snapshot if `data` aliases our backing buffer so header writes or
    // ArrayBuffer.prototype.transfer() growth cannot overwrite or detach it.
    if (data.buffer === this.#bytes.buffer) {
      data = data.slice();
    }
    const p = this.#pos;
    if (len <= NumericLimits.uint_8_max) {
      this.#ensure(2 + len);
      const b = this.#bytes;
      b[p] = Formats.bin_8;
      b[p + 1] = len;
      b.set(data, p + 2);
      this.#pos = p + 2 + len;
    } else if (len <= NumericLimits.uint_16_max) {
      this.#ensure(3 + len);
      const b = this.#bytes;
      b[p] = Formats.bin_16;
      b[p + 1] = len >>> 8;
      b[p + 2] = len;
      b.set(data, p + 3);
      this.#pos = p + 3 + len;
    } else {
      this.#ensure(5 + len);
      const b = this.#bytes;
      b[p] = Formats.bin_32;
      b[p + 1] = len >>> 24;
      b[p + 2] = len >>> 16;
      b[p + 3] = len >>> 8;
      b[p + 4] = len;
      b.set(data, p + 5);
      this.#pos = p + 5 + len;
    }
  }

  /**
   * the number of objects in the map will be 2*lenInObjects (key+value)
   */
  addMapHeader(lenInObjects: number) {
    this.#addContainerHeader(
      lenInObjects,
      "map",
      Formats.fixmap_start,
      Formats.map_16,
      Formats.map_32,
    );
  }

  /**
   * Adds an array header for a given number of elements.
   * Elements must be added separately after calling this.
   * @param lenInObjects - Number of elements that will follow
   */
  addArrayHeader(lenInObjects: number) {
    this.#addContainerHeader(
      lenInObjects,
      "array",
      Formats.fixarray_start,
      Formats.array_16,
      Formats.array_32,
    );
  }

  #addContainerHeader(
    length: number,
    kind: "map" | "array",
    fixStart: number,
    format16: number,
    format32: number,
  ) {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > NumericLimits.uint_32_max
    ) {
      throw new Error(`Invalid ${kind} length: ${length}`);
    }
    if (length < 16) {
      this.#ensure(1);
      this.#bytes[this.#pos++] = fixStart | length;
    } else if (length <= NumericLimits.uint_16_max) {
      this.#ensure(3);
      const p = this.#pos;
      const b = this.#bytes;
      b[p] = format16;
      b[p + 1] = length >>> 8;
      b[p + 2] = length;
      this.#pos = p + 3;
    } else {
      this.#ensure(5);
      const p = this.#pos;
      const b = this.#bytes;
      b[p] = format32;
      b[p + 1] = length >>> 24;
      b[p + 2] = length >>> 16;
      b[p + 3] = length >>> 8;
      b[p + 4] = length;
      this.#pos = p + 5;
    }
  }

  /**
   * Adds an extension type to the buffer.
   * @param typeAsInt8 - Extension type identifier (-128 to 127)
   * @param array - The extension data
   * @throws If typeAsInt8 is out of range
   */
  addExt(
    typeAsInt8: number,
    array: ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
  ) {
    if (!Number.isInteger(typeAsInt8)) {
      throw new Error("typeAsInt8 must be an integer");
    }
    if (typeAsInt8 < -128 || typeAsInt8 > 127) {
      throw new Error("typeAsInt8 is out of range (-128<=x<=127)");
    }

    let data = intoUint8Array(array);
    const len = data.byteLength;
    if (len > NumericLimits.uint_32_max) {
      throw new Error(
        `extension data length exceeds the limit of msgpack: ${len}`,
      );
    }
    // Snapshot if `data` aliases our backing buffer so header writes or
    // ArrayBuffer.prototype.transfer() growth cannot overwrite or detach it.
    if (data.buffer === this.#bytes.buffer) {
      data = data.slice();
    }

    let p = this.#pos;
    switch (len) {
      case 1:
        this.#ensure(3);
        this.#bytes[p++] = Formats.fixext_1;
        break;
      case 2:
        this.#ensure(4);
        this.#bytes[p++] = Formats.fixext_2;
        break;
      case 4:
        this.#ensure(6);
        this.#bytes[p++] = Formats.fixext_4;
        break;
      case 8:
        this.#ensure(10);
        this.#bytes[p++] = Formats.fixext_8;
        break;
      case 16:
        this.#ensure(18);
        this.#bytes[p++] = Formats.fixext_16;
        break;
      default:
        if (len <= NumericLimits.uint_8_max) {
          this.#ensure(3 + len);
          const b = this.#bytes;
          b[p++] = Formats.ext_8;
          b[p++] = len;
        } else if (len <= NumericLimits.uint_16_max) {
          this.#ensure(4 + len);
          const b = this.#bytes;
          b[p++] = Formats.ext_16;
          b[p++] = len >>> 8;
          b[p++] = len;
        } else {
          this.#ensure(6 + len);
          const b = this.#bytes;
          b[p++] = Formats.ext_32;
          b[p++] = len >>> 24;
          b[p++] = len >>> 16;
          b[p++] = len >>> 8;
          b[p++] = len;
        }
    }
    const b = this.#bytes;
    b[p++] = typeAsInt8 & 0xff;
    b.set(data, p);
    this.#pos = p + len;
  }

  /**
   * Adds a Date as a MessagePack timestamp extension.
   * @param date - The Date to serialize
   */
  addDate(date: Date) {
    const msec = date.getTime();
    if (Number.isNaN(msec)) {
      throw new Error("Cannot serialize an invalid Date");
    }
    // Modulo arithmetic keeps nsec in [0, 999_000_000] and avoids float
    // rounding errors from `msec / 1000` near ±8.64e15.
    const rem = ((msec % 1000) + 1000) % 1000;
    const sec = (msec - rem) / 1000;
    const nsec = rem * 1e6;

    const p = this.#pos;
    if (sec >= 0 && sec <= TIMESTAMP64_MAX_SEC) {
      if (nsec === 0 && sec <= NumericLimits.uint_32_max) {
        // timestamp 32 (fixext 4)
        this.#ensure(6);
        const b = this.#bytes;
        b[p] = Formats.fixext_4;
        b[p + 1] = Extensions.TimeStamp & 0xff;
        b[p + 2] = sec >>> 24;
        b[p + 3] = sec >>> 16;
        b[p + 4] = sec >>> 8;
        b[p + 5] = sec;
        this.#pos = p + 6;
      } else {
        // timestamp 64 (fixext 8)
        this.#ensure(10);
        const b = this.#bytes;
        const secHigh = Math.floor(sec / 0x100000000);
        const hi = ((nsec << 2) | (secHigh & 0x3)) >>> 0;
        const lo = sec >>> 0;
        b[p] = Formats.fixext_8;
        b[p + 1] = Extensions.TimeStamp & 0xff;
        b[p + 2] = hi >>> 24;
        b[p + 3] = hi >>> 16;
        b[p + 4] = hi >>> 8;
        b[p + 5] = hi;
        b[p + 6] = lo >>> 24;
        b[p + 7] = lo >>> 16;
        b[p + 8] = lo >>> 8;
        b[p + 9] = lo;
        this.#pos = p + 10;
      }
    } else {
      // timestamp 96 (ext 8, length 12)
      this.#ensure(15);
      const b = this.#bytes;
      const secHigh = Math.floor(sec / 0x1_0000_0000);
      const secLow = sec >>> 0;
      b[p] = Formats.ext_8;
      b[p + 1] = 12;
      b[p + 2] = Extensions.TimeStamp & 0xff;
      b[p + 3] = nsec >>> 24;
      b[p + 4] = nsec >>> 16;
      b[p + 5] = nsec >>> 8;
      b[p + 6] = nsec;
      b[p + 7] = secHigh >> 24;
      b[p + 8] = secHigh >> 16;
      b[p + 9] = secHigh >> 8;
      b[p + 10] = secHigh;
      b[p + 11] = secLow >>> 24;
      b[p + 12] = secLow >>> 16;
      b[p + 13] = secLow >>> 8;
      b[p + 14] = secLow;
      this.#pos = p + 15;
    }
  }

  /**
   * Serializes any JavaScript value automatically.
   * Handles primitives, arrays, Maps, Sets, Dates, and plain objects.
   * If serialization throws, the internal write position is rolled back so no
   * partial bytes remain in the buffer.
   * @param arg - The value to serialize
   * @param options - Serialization options
   * @throws For symbols, functions, and non-plain built-in objects which cannot be serialized
   */
  add(arg: unknown, options?: SerializeOptions): void {
    const startPos = this.#pos;
    try {
      this.#add(arg, options);
    } catch (e) {
      this.#pos = startPos;
      throw e;
    }
  }

  #add(arg: unknown, options?: SerializeOptions): void {
    switch (typeof arg) {
      case "string":
        this.addString(arg);
        return;
      case "number":
        if (Number.isSafeInteger(arg)) {
          this.#addSafeInt(arg);
        } else if (
          options?.serializeNumbersAsFloats &&
          !Number.isInteger(arg)
        ) {
          this.#ensure(5);
          const p = this.#pos;
          this.#bytes[p] = Formats.float_32;
          this.#getView().setFloat32(p + 1, arg);
          this.#pos = p + 5;
        } else {
          this.#ensure(9);
          const p = this.#pos;
          this.#bytes[p] = Formats.float_64;
          this.#getView().setFloat64(p + 1, arg);
          this.#pos = p + 9;
        }
        return;
      case "bigint":
        this.addBigInt(arg);
        return;
      case "boolean":
        this.addBoolean(arg);
        return;
      case "symbol":
        throw new Error("Cannot serialize symbol");
      case "undefined":
        this.addNil();
        return;
      case "object": {
        if (arg === null) {
          this.addNil();
          return;
        }
        const proto: unknown = Object.getPrototypeOf(arg);
        const isPlainObject = proto === Object.prototype || proto === null;
        if (!isPlainObject && !Array.isArray(arg)) {
          if (ArrayBuffer.isView(arg)) {
            if (
              arg instanceof Uint8Array ||
              arg instanceof DataView ||
              options?.transferTypedArraysAsBinary ||
              !("length" in arg)
            ) {
              this.addBinary(arg);
              return;
            }
            const typed = arg as
              | Int8Array
              | Uint8ClampedArray
              | Int16Array
              | Uint16Array
              | Int32Array
              | Uint32Array
              | Float16Array
              | Float32Array
              | Float64Array
              | BigInt64Array
              | BigUint64Array;
            const items: Iterable<number | bigint> =
              typed.buffer === this.#bytes.buffer ? [...typed] : typed;
            this.addArrayHeader(typed.length);
            for (const o of items) {
              this.#add(o, options);
            }
            return;
          }
          if (arg instanceof Date) {
            this.addDate(arg);
            return;
          }
          if (!(arg instanceof Map) && !(arg instanceof Set)) {
            if (isArrayBuffer(arg) || isSharedArrayBuffer(arg)) {
              this.addBinary(arg);
              return;
            }
            if (
              arg instanceof RegExp ||
              Error.isError(arg) ||
              arg instanceof WeakMap ||
              arg instanceof WeakSet ||
              arg instanceof Promise ||
              arg instanceof URL
            ) {
              throw new Error(
                `Cannot serialize ${Object.prototype.toString.call(arg)}`,
              );
            }
          }
        }

        const stack = this.#stack;
        const depth = stack.length;
        let seen = this.#seen;
        if (seen === undefined && depth < CYCLE_STACK_MAX_LINEAR) {
          for (let i = 0; i < depth; i++) {
            if (stack[i] === arg) {
              throw new Error("Cannot serialize a cyclic structure");
            }
          }
        } else {
          if (seen === undefined) {
            seen = new Set<object>(stack);
            this.#seen = seen;
          }
          if (seen.has(arg)) {
            throw new Error("Cannot serialize a cyclic structure");
          }
          seen.add(arg);
        }
        stack.push(arg);

        try {
          if (!isPlainObject) {
            if (Array.isArray(arg)) {
              this.addArrayHeader(arg.length);
              for (const o of arg) {
                this.#add(o, options);
              }
              return;
            }
            if (arg instanceof Map) {
              this.addMapHeader(arg.size);
              for (const [k, v] of arg) {
                this.#add(k, options);
                this.#add(v, options);
              }
              return;
            }
            if (arg instanceof Set) {
              this.addArrayHeader(arg.size);
              for (const o of arg) {
                this.#add(o, options);
              }
              return;
            }
          }
          const record = arg as Record<string, unknown>;
          const keys = Object.keys(record);
          this.addMapHeader(keys.length);
          for (const key of keys) {
            this.addString(key);
            this.#add(record[key], options);
          }
        } finally {
          stack.pop();
          if (this.#seen !== undefined) {
            this.#seen.delete(arg);
            if (stack.length === 0) {
              this.#seen = undefined;
            }
          }
        }
        return;
      }
      case "function":
        throw new Error("Cannot serialize function");
    }
  }

  #bytes: Uint8Array<ArrayBuffer>;
  #view: DataView | undefined;
  #pos = 0;
  readonly #automaticallyExtendBuffer: boolean;
  readonly #stack: object[] = [];
  #seen: Set<object> | undefined;
}

let sharedSerializer: Serializer | undefined;
let sharedSerializerInUse = false;

/**
 * Serializes a JavaScript value to MessagePack format.
 * Convenience function that uses a reusable Serializer internally and returns
 * an exact-sized copy.
 *
 * BigInts within the safe integer range are encoded as integers and therefore
 * decode back as `number`, not `bigint`.
 * @param arg - The value to serialize
 * @param options - Optional serialization options
 * @returns The serialized binary data
 * @example
 * ```ts
 * const data = serialize({ hello: "world", count: 42 });
 * ```
 */
export function serialize(
  arg: unknown,
  options?: SerializeOptions,
): Uint8Array {
  if (sharedSerializerInUse) {
    const s = new Serializer();
    s.add(arg, options);
    return s.getCopy();
  }
  const s = (sharedSerializer ??= new Serializer());
  sharedSerializerInUse = true;
  let shouldCheckShrink = true;
  try {
    s.add(arg, options);
    const copy = s.getCopy();
    // Power-of-2 growth from 2048 bytes cannot exceed 64 KiB for outputs <= 16 KiB
    // (even accounting for 3x worst-case UTF-8 string reservation).
    shouldCheckShrink =
      copy.byteLength > MAX_REUSABLE_SERIALIZER_BUFFER_SIZE / 4;
    return copy;
  } finally {
    s.reset();
    if (
      shouldCheckShrink &&
      s.getBufferView().buffer.byteLength > MAX_REUSABLE_SERIALIZER_BUFFER_SIZE
    ) {
      sharedSerializer = undefined;
    }
    sharedSerializerInUse = false;
  }
}

function validateNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
}

function validateTimestampNsec(nsec: number): void {
  if (nsec > 999_999_999) {
    throw new Error(
      `Invalid MessagePack timestamp nanoseconds: ${nsec} (must be <= 999999999)`,
    );
  }
}

function setMapObjectProperty(
  target: Record<string | number, unknown>,
  key: string | number,
  value: unknown,
): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

/**
 * Stateful MessagePack decoder operating directly on a `Uint8Array` range with
 * a lazy `DataView`, avoiding per-call `DataReader` and closure allocations.
 */
class Decoder {
  #bytes: Uint8Array = EMPTY_UINT8;
  #view: DataView | undefined;
  #pos = 0;
  #end = 0;
  #depth = 0;
  #maxDepth = DEFAULT_MAX_DEPTH;
  #mapMode: DeserializeMapMode = "object";
  #extensionHandler: ((type: number, data: DataReader) => unknown) | undefined;

  get pos(): number {
    return this.#pos;
  }

  /** Releases references to input buffers and handlers. */
  clear(): void {
    this.#bytes = EMPTY_UINT8;
    this.#view = undefined;
    this.#extensionHandler = undefined;
    this.#depth = 0;
  }

  /** Decodes a single MessagePack value from `bytes[start..end)`. */
  decode(
    bytes: Uint8Array,
    start: number,
    end: number,
    extensionHandler: ((type: number, data: DataReader) => unknown) | undefined,
    maxDepth: number,
    mapMode: DeserializeMapMode,
  ): unknown {
    if (this.#bytes !== bytes) {
      this.#bytes = bytes;
      this.#view = undefined;
    }
    this.#pos = start;
    this.#end = end;
    this.#depth = 0;
    this.#maxDepth = maxDepth;
    this.#mapMode = mapMode;
    this.#extensionHandler = extensionHandler;
    return this.#next();
  }

  #getView(): DataView {
    return (this.#view ??= new DataView(
      this.#bytes.buffer,
      this.#bytes.byteOffset,
      this.#bytes.byteLength,
    ));
  }

  #readUint8(): number {
    const p = this.#pos;
    if (p >= this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 1;
    return this.#bytes[p] ?? 0;
  }

  #readInt8(): number {
    const b = this.#readUint8();
    return b >= 0x80 ? b - 0x100 : b;
  }

  #readUint16(): number {
    const p = this.#pos;
    if (p + 2 > this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 2;
    const b = this.#bytes;
    return ((b[p] ?? 0) << 8) | (b[p + 1] ?? 0);
  }

  #readInt16(): number {
    const v = this.#readUint16();
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  #readUint32(): number {
    const p = this.#pos;
    if (p + 4 > this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 4;
    const b = this.#bytes;
    return (
      (((b[p] ?? 0) << 24) |
        ((b[p + 1] ?? 0) << 16) |
        ((b[p + 2] ?? 0) << 8) |
        (b[p + 3] ?? 0)) >>>
      0
    );
  }

  #readInt32(): number {
    const p = this.#pos;
    if (p + 4 > this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 4;
    const b = this.#bytes;
    return (
      ((b[p] ?? 0) << 24) |
      ((b[p + 1] ?? 0) << 16) |
      ((b[p + 2] ?? 0) << 8) |
      (b[p + 3] ?? 0)
    );
  }

  #readFloat32(): number {
    const p = this.#pos;
    if (p + 4 > this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 4;
    return this.#getView().getFloat32(p);
  }

  #readFloat64(): number {
    const p = this.#pos;
    if (p + 8 > this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 8;
    return this.#getView().getFloat64(p);
  }

  #readUint64(): number | bigint {
    const p = this.#pos;
    if (p + 8 > this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 8;
    const b = this.#bytes;
    const high =
      (((b[p] ?? 0) << 24) |
        ((b[p + 1] ?? 0) << 16) |
        ((b[p + 2] ?? 0) << 8) |
        (b[p + 3] ?? 0)) >>>
      0;
    if (high < 0x200_000) {
      const low =
        (((b[p + 4] ?? 0) << 24) |
          ((b[p + 5] ?? 0) << 16) |
          ((b[p + 6] ?? 0) << 8) |
          (b[p + 7] ?? 0)) >>>
        0;
      return high * 0x1_0000_0000 + low;
    }
    return this.#getView().getBigUint64(p);
  }

  #readInt64(): number | bigint {
    const p = this.#pos;
    if (p + 8 > this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 8;
    const b = this.#bytes;
    const high =
      ((b[p] ?? 0) << 24) |
      ((b[p + 1] ?? 0) << 16) |
      ((b[p + 2] ?? 0) << 8) |
      (b[p + 3] ?? 0);
    if (high > -0x200_000 && high < 0x200_000) {
      const low =
        (((b[p + 4] ?? 0) << 24) |
          ((b[p + 5] ?? 0) << 16) |
          ((b[p + 6] ?? 0) << 8) |
          (b[p + 7] ?? 0)) >>>
        0;
      return high * 0x1_0000_0000 + low;
    }
    if (high === -0x200_000) {
      const low =
        (((b[p + 4] ?? 0) << 24) |
          ((b[p + 5] ?? 0) << 16) |
          ((b[p + 6] ?? 0) << 8) |
          (b[p + 7] ?? 0)) >>>
        0;
      if (low !== 0) {
        return high * 0x1_0000_0000 + low;
      }
    }
    return this.#getView().getBigInt64(p);
  }

  #readBinary(byteLength: number): Uint8Array {
    const start = this.#pos;
    const end = start + byteLength;
    if (end > this.#end) {
      throw new IncompleteDataError(
        `length (${byteLength}) exceeds the remaining size of the buffer (${this.#end - start})`,
      );
    }
    this.#pos = end;
    return this.#bytes.subarray(start, end);
  }

  #readString(byteLength: number): string {
    if (byteLength === 0) return "";
    const start = this.#pos;
    const end = start + byteLength;
    if (end > this.#end) {
      throw new IncompleteDataError(
        `length (${byteLength}) exceeds the remaining size of the buffer (${this.#end - start})`,
      );
    }
    const bytes = this.#bytes;
    const slice = bytes.subarray(start, end);
    const input = isSharedArrayBuffer(bytes.buffer) ? slice.slice() : slice;
    const decoded = DataReader.textDecoder.decode(input);
    this.#pos = end;
    return decoded;
  }

  /**
   * https://github.com/msgpack/msgpack/blob/master/spec.md#timestamp-extension-type
   */
  #readTimestamp(dataStart: number, length: number): unknown {
    const b = this.#bytes;
    switch (length) {
      case 4: {
        const sec =
          (((b[dataStart] ?? 0) << 24) |
            ((b[dataStart + 1] ?? 0) << 16) |
            ((b[dataStart + 2] ?? 0) << 8) |
            (b[dataStart + 3] ?? 0)) >>>
          0;
        return new Date(sec * 1e3);
      }
      case 8: {
        const nsec30AndSecHigh2 =
          (((b[dataStart] ?? 0) << 24) |
            ((b[dataStart + 1] ?? 0) << 16) |
            ((b[dataStart + 2] ?? 0) << 8) |
            (b[dataStart + 3] ?? 0)) >>>
          0;
        const secLow32 =
          (((b[dataStart + 4] ?? 0) << 24) |
            ((b[dataStart + 5] ?? 0) << 16) |
            ((b[dataStart + 6] ?? 0) << 8) |
            (b[dataStart + 7] ?? 0)) >>>
          0;
        const sec = (nsec30AndSecHigh2 & 0x3) * 0x100000000 + secLow32;
        const nsec = nsec30AndSecHigh2 >>> 2;
        validateTimestampNsec(nsec);
        return new Date(sec * 1e3 + Math.trunc(nsec / 1e6));
      }
      case 12: {
        const nsec =
          (((b[dataStart] ?? 0) << 24) |
            ((b[dataStart + 1] ?? 0) << 16) |
            ((b[dataStart + 2] ?? 0) << 8) |
            (b[dataStart + 3] ?? 0)) >>>
          0;
        const sec = this.#getView().getBigInt64(dataStart + 4);
        validateTimestampNsec(nsec);
        const ms = sec * 1000n + BigInt(Math.trunc(nsec / 1e6));
        if (ms < -MAX_DATE_MS || ms > MAX_DATE_MS) {
          if (this.#extensionHandler !== undefined) {
            return this.#extensionHandler(
              Extensions.TimeStamp,
              new DataReader(b, dataStart, length, false),
            );
          }
          throw new RangeError(
            `MessagePack timestamp (${sec}s, ${nsec}ns) is outside the JavaScript Date range`,
          );
        }
        return new Date(Number(ms));
      }
      default:
        throw new Error(
          `Unexpected timestamp data size (expected [4, 8, 12]) got ${length}`,
        );
    }
  }

  #handleExtension(length: number): unknown {
    if (this.#pos + 1 + length > this.#end) {
      throw new IncompleteDataError();
    }
    const typeByte = this.#bytes[this.#pos++] ?? 0;
    const type = typeByte >= 0x80 ? typeByte - 0x100 : typeByte;
    const dataStart = this.#pos;
    this.#pos = dataStart + length;
    if (type === Extensions.TimeStamp) {
      return this.#readTimestamp(dataStart, length);
    }
    if (this.#extensionHandler === undefined) {
      throw new Error(`cannot handle unknown extension ${type}`);
    }
    return this.#extensionHandler(
      type,
      new DataReader(this.#bytes, dataStart, length, false),
    );
  }

  #enterContainer(): void {
    if (this.#depth >= this.#maxDepth) {
      throw new Error(
        `MessagePack nesting exceeds the maximum depth of ${this.#maxDepth}`,
      );
    }
    this.#depth++;
  }

  #handleArray(length: number): unknown[] {
    // Every element needs at least one byte. Reject absurd lengths before
    // allocating an array so a 5-byte header cannot request a 4-billion
    // element allocation.
    const remaining = this.#end - this.#pos;
    if (length > remaining) {
      throw new IncompleteDataError(
        `array length ${length} exceeds the remaining ${remaining} bytes`,
      );
    }
    this.#enterContainer();
    const r: unknown[] = new Array<unknown>(length);
    for (let i = 0; i < length; ++i) {
      r[i] = this.#next();
    }
    this.#depth--;
    return r;
  }

  #handleMap(length: number): unknown {
    // Every key and value needs at least one byte.
    const remaining = this.#end - this.#pos;
    if (length * 2 > remaining) {
      throw new IncompleteDataError(
        `map length ${length} exceeds the remaining ${remaining} bytes`,
      );
    }
    this.#enterContainer();
    const mapMode = this.#mapMode;
    if (mapMode === "map") {
      const result = new Map<unknown, unknown>();
      for (let i = 0; i < length; ++i) {
        result.set(this.#next(), this.#next());
      }
      this.#depth--;
      return result;
    }
    if (mapMode === "object") {
      const result: Record<string | number, unknown> = {};
      for (let i = 0; i < length; ++i) {
        const key = this.#next();
        if (typeof key !== "string" && typeof key !== "number") {
          throw new Error(
            `map key must be string or number, got ${typeof key}`,
          );
        }
        const value = this.#next();
        setMapObjectProperty(result, key, value);
      }
      this.#depth--;
      return result;
    }

    // mapMode === "auto": optimistically populate a plain object while keys are
    // non-digit-starting strings (preserving exact insertion order and avoiding
    // `[key, value]` tuple allocations). If a numeric or digit-starting string
    // key appears, buffer remaining entries in flat arrays so a later
    // non-string/number key can still build an exact Map (preserving 1 vs "1"
    // and insertion order).
    const result: Record<string | number, unknown> = {};
    for (let i = 0; i < length; ++i) {
      const key = this.#next();
      const value = this.#next();
      if (typeof key === "string") {
        const c0 = key.charCodeAt(0);
        if (!(c0 >= 48 && c0 <= 57)) {
          setMapObjectProperty(result, key, value);
          continue;
        }
      } else if (typeof key !== "number") {
        const map = new Map<unknown, unknown>();
        for (const k of Object.keys(result)) {
          map.set(k, result[k]);
        }
        map.set(key, value);
        for (let j = i + 1; j < length; ++j) {
          map.set(this.#next(), this.#next());
        }
        this.#depth--;
        return map;
      }

      // Numeric or digit-starting string key: buffer from here in flat arrays.
      const tailKeys: (string | number)[] = [key];
      const tailValues: unknown[] = [value];
      for (let j = i + 1; j < length; ++j) {
        const k = this.#next();
        const v = this.#next();
        if (typeof k !== "string" && typeof k !== "number") {
          const map = new Map<unknown, unknown>();
          for (const pk of Object.keys(result)) {
            map.set(pk, result[pk]);
          }
          for (let t = 0; t < tailKeys.length; ++t) {
            map.set(tailKeys[t], tailValues[t]);
          }
          map.set(k, v);
          for (let r = j + 1; r < length; ++r) {
            map.set(this.#next(), this.#next());
          }
          this.#depth--;
          return map;
        }
        tailKeys.push(k);
        tailValues.push(v);
      }
      for (let t = 0; t < tailKeys.length; ++t) {
        const tk = tailKeys[t];
        if (tk !== undefined) {
          setMapObjectProperty(result, tk, tailValues[t]);
        }
      }
      this.#depth--;
      return result;
    }
    this.#depth--;
    return result;
  }

  #next(): unknown {
    const p = this.#pos;
    if (p >= this.#end) {
      throw new IncompleteDataError();
    }
    this.#pos = p + 1;
    const format = this.#bytes[p] ?? 0;
    if (format <= Formats.positive_fixint_end) {
      return format;
    }
    if (format >= Formats.negative_fixint_start) {
      return format - 0x100;
    }
    if (format <= Formats.fixmap_end) {
      return this.#handleMap(format & 0x0f);
    }
    if (format <= Formats.fixarray_end) {
      return this.#handleArray(format & 0x0f);
    }
    if (format <= Formats.fixstr_end) {
      return this.#readString(format & 0x1f);
    }

    switch (format) {
      case Formats.nil:
        return undefined;
      case Formats.never_used:
        throw new Error("Invalid MessagePack format 0xc1");
      case Formats.boolean_false:
        return false;
      case Formats.boolean_true:
        return true;
      case Formats.bin_8:
        return this.#readBinary(this.#readUint8());
      case Formats.bin_16:
        return this.#readBinary(this.#readUint16());
      case Formats.bin_32:
        return this.#readBinary(this.#readUint32());
      case Formats.ext_8:
        return this.#handleExtension(this.#readUint8());
      case Formats.ext_16:
        return this.#handleExtension(this.#readUint16());
      case Formats.ext_32:
        return this.#handleExtension(this.#readUint32());
      case Formats.float_32:
        return this.#readFloat32();
      case Formats.float_64:
        return this.#readFloat64();
      case Formats.uint_8:
        return this.#readUint8();
      case Formats.uint_16:
        return this.#readUint16();
      case Formats.uint_32:
        return this.#readUint32();
      case Formats.uint_64:
        return this.#readUint64();
      case Formats.int_8:
        return this.#readInt8();
      case Formats.int_16:
        return this.#readInt16();
      case Formats.int_32:
        return this.#readInt32();
      case Formats.int_64:
        return this.#readInt64();
      case Formats.fixext_1:
        return this.#handleExtension(1);
      case Formats.fixext_2:
        return this.#handleExtension(2);
      case Formats.fixext_4:
        return this.#handleExtension(4);
      case Formats.fixext_8:
        return this.#handleExtension(8);
      case Formats.fixext_16:
        return this.#handleExtension(16);
      case Formats.str_8:
        return this.#readString(this.#readUint8());
      case Formats.str_16:
        return this.#readString(this.#readUint16());
      case Formats.str_32:
        return this.#readString(this.#readUint32());
      case Formats.array_16:
        return this.#handleArray(this.#readUint16());
      case Formats.array_32:
        return this.#handleArray(this.#readUint32());
      case Formats.map_16:
        return this.#handleMap(this.#readUint16());
      case Formats.map_32:
        return this.#handleMap(this.#readUint32());
    }
  }
}

const sharedDecoder = /* @__PURE__ */ new Decoder();
let sharedDecoderInUse = false;

/**
 * Deserializes MessagePack binary data to a JavaScript value.
 * Binary and extension payloads are returned as views into `buffer`; copy them
 * if the input buffer will be reused.
 *
 * MessagePack `nil` (`0xc0`) intentionally decodes to `undefined` (not `null`).
 * 64-bit integers within the JS safe range decode to `number`, wider values to
 * `bigint`. Timestamp extensions decode to `Date`, so sub-millisecond precision
 * is truncated; Timestamp 96 values outside the JS `Date` range delegate to
 * `extensionHandler(-1, data)` when provided or throw a `RangeError`. By
 * default (`mapMode: "object"`), maps with `string` or `number` keys become
 * plain objects (last value wins on duplicate keys) and other key types throw.
 * Set `mapMode: "auto"` to fall back to `Map` for other key types, or
 * `mapMode: "map"` to decode all maps as `Map` instances.
 * @param buffer - The binary data to deserialize
 * @param extensionHandler - Optional handler for custom extension types
 * @param options - Deserialization options and limits
 * @returns The deserialized JavaScript value
 * @throws {IncompleteDataError} If the buffer is empty or truncated
 * @example
 * ```ts
 * const value = deserialize(data) as { hello: string; count: number };
 * ```
 */
export function deserialize(
  buffer: DataReader | Uint8Array,
  extensionHandler?: (type: number, data: DataReader) => unknown,
  options?: DeserializeOptions,
): unknown {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  validateNonNegativeInteger("maxDepth", maxDepth);
  const mapMode = options?.mapMode ?? "object";
  const isStreamReader = buffer instanceof DataReader;
  const bytes = isStreamReader ? buffer.asUint8Array() : buffer;
  const startPos = isStreamReader ? buffer.pos : 0;
  const end = bytes.byteLength;

  const useShared = !sharedDecoderInUse;
  const decoder = useShared ? sharedDecoder : new Decoder();
  if (useShared) {
    sharedDecoderInUse = true;
  }
  try {
    const result = decoder.decode(
      bytes,
      startPos,
      end,
      extensionHandler,
      maxDepth,
      mapMode,
    );
    if (isStreamReader) {
      buffer.pos = decoder.pos;
    } else if (decoder.pos < end) {
      throw new Error(
        `Unexpected trailing bytes after MessagePack value (${end - decoder.pos} remaining)`,
      );
    }
    return result;
  } finally {
    decoder.clear();
    if (useShared) {
      sharedDecoderInUse = false;
    }
  }
}

/**
 * Returns a sound lower bound on the byte length of the MessagePack value
 * starting at `chunk[offset]`.
 */
function minMessageBytes(chunk: Uint8Array, offset: number): number {
  const avail = chunk.length - offset;
  const format = chunk[offset] ?? 0;
  if (
    format <= Formats.positive_fixint_end ||
    format >= Formats.negative_fixint_start
  ) {
    return 1;
  }
  if (format <= Formats.fixmap_end) {
    return 1 + 2 * (format & 0x0f);
  }
  if (format <= Formats.fixarray_end) {
    return 1 + (format & 0x0f);
  }
  if (format <= Formats.fixstr_end) {
    return 1 + (format & 0x1f);
  }
  switch (format) {
    case Formats.nil:
    case Formats.never_used:
    case Formats.boolean_false:
    case Formats.boolean_true:
      return 1;
    case Formats.uint_8:
    case Formats.int_8:
      return 2;
    case Formats.uint_16:
    case Formats.int_16:
    case Formats.fixext_1:
      return 3;
    case Formats.fixext_2:
      return 4;
    case Formats.float_32:
    case Formats.uint_32:
    case Formats.int_32:
      return 5;
    case Formats.fixext_4:
      return 6;
    case Formats.float_64:
    case Formats.uint_64:
    case Formats.int_64:
      return 9;
    case Formats.fixext_8:
      return 10;
    case Formats.fixext_16:
      return 18;
    case Formats.bin_8:
    case Formats.str_8:
      return avail < 2 ? 2 : 2 + (chunk[offset + 1] ?? 0);
    case Formats.ext_8:
      return avail < 2 ? 3 : 3 + (chunk[offset + 1] ?? 0);
    case Formats.bin_16:
    case Formats.str_16:
    case Formats.array_16:
      return avail < 3
        ? 3
        : 3 + (((chunk[offset + 1] ?? 0) << 8) | (chunk[offset + 2] ?? 0));
    case Formats.ext_16:
      return avail < 3
        ? 4
        : 4 + (((chunk[offset + 1] ?? 0) << 8) | (chunk[offset + 2] ?? 0));
    case Formats.map_16:
      return avail < 3
        ? 3
        : 3 + 2 * (((chunk[offset + 1] ?? 0) << 8) | (chunk[offset + 2] ?? 0));
    case Formats.bin_32:
    case Formats.str_32:
    case Formats.array_32:
      return avail < 5
        ? 5
        : 5 +
            ((((chunk[offset + 1] ?? 0) << 24) |
              ((chunk[offset + 2] ?? 0) << 16) |
              ((chunk[offset + 3] ?? 0) << 8) |
              (chunk[offset + 4] ?? 0)) >>>
              0);
    case Formats.ext_32:
      return avail < 5
        ? 6
        : 6 +
            ((((chunk[offset + 1] ?? 0) << 24) |
              ((chunk[offset + 2] ?? 0) << 16) |
              ((chunk[offset + 3] ?? 0) << 8) |
              (chunk[offset + 4] ?? 0)) >>>
              0);
    case Formats.map_32:
      return avail < 5
        ? 5
        : 5 +
            2 *
              ((((chunk[offset + 1] ?? 0) << 24) |
                ((chunk[offset + 2] ?? 0) << 16) |
                ((chunk[offset + 3] ?? 0) << 8) |
                (chunk[offset + 4] ?? 0)) >>>
                0);
    default:
      return 1;
  }
}

/** Finds message boundaries without decoding values or invoking extensions. */
class MessageFramer {
  // Each stack entry holds the remaining values in a container. The bottom
  // entry holds the single top-level value.
  #items = [1];
  #pendingItems = 1;
  #format = 0;
  #length = 0;
  #lengthBytes = 0;
  #payloadBytes = 0;
  #size = 0;
  readonly #maxSize: number;
  readonly #maxDepth: number;

  constructor(maxSize: number, maxDepth: number) {
    this.#maxSize = maxSize;
    this.#maxDepth = maxDepth;
  }

  get complete(): boolean {
    return this.#items.length === 0;
  }

  /**
   * Returns the exact total byte length of the current in-progress message when
   * no further items or header length bytes remain (e.g. a top-level or
   * trailing `bin`/`str`/`ext` payload), or `undefined` otherwise.
   */
  get exactSize(): number | undefined {
    if (
      this.#pendingItems === 0 &&
      this.#lengthBytes === 0 &&
      this.#payloadBytes > 0
    ) {
      return this.#size + this.#payloadBytes;
    }
    return undefined;
  }

  reset(): void {
    this.#items.length = 0;
    this.#items.push(1);
    this.#pendingItems = 1;
    this.#format = 0;
    this.#length = 0;
    this.#lengthBytes = 0;
    this.#payloadBytes = 0;
    this.#size = 0;
  }

  /** Consumes input up to the end of one value or the end of this chunk. */
  read(chunk: Uint8Array, start: number): number {
    const limit =
      this.#maxSize === 0
        ? chunk.length
        : Math.min(chunk.length, start + this.#maxSize - this.#size);
    let offset = start;
    while (offset < limit && !this.complete) {
      if (this.#payloadBytes > 0) {
        const skip = Math.min(this.#payloadBytes, limit - offset);
        this.#payloadBytes -= skip;
        offset += skip;
      } else {
        const byte = chunk[offset++] ?? 0;
        if (this.#lengthBytes > 0) {
          this.#length = this.#length * 256 + byte;
          this.#lengthBytes--;
          if (this.#lengthBytes === 0) {
            this.#readLength();
            this.#checkMinSize(this.#size + (offset - start));
          }
        } else {
          const parent = this.#items.length - 1;
          this.#items[parent] = (this.#items[parent] ?? 0) - 1;
          this.#pendingItems--;
          this.#readFormat(byte);
          this.#checkMinSize(this.#size + (offset - start));
        }
      }
      if (this.#lengthBytes === 0 && this.#payloadBytes === 0) {
        while (this.#items[this.#items.length - 1] === 0) this.#items.pop();
      }
    }
    this.#size += offset - start;
    return offset;
  }

  #checkMinSize(consumed: number): void {
    if (
      this.#maxSize > 0 &&
      consumed + this.#lengthBytes + this.#payloadBytes + this.#pendingItems >
        this.#maxSize
    ) {
      throw new Error(
        `MessagePack message exceeds the configured maximum of ${this.#maxSize} bytes`,
      );
    }
  }

  #container(items: number): void {
    if (this.#items.length > this.#maxDepth) {
      throw new Error(
        `MessagePack nesting exceeds the maximum depth of ${this.#maxDepth}`,
      );
    }
    this.#items.push(items);
    this.#pendingItems += items;
  }

  #readLength(): void {
    switch (this.#format) {
      case Formats.array_16:
      case Formats.array_32:
        this.#container(this.#length);
        break;
      case Formats.map_16:
      case Formats.map_32:
        this.#container(2 * this.#length);
        break;
      case Formats.ext_8:
      case Formats.ext_16:
      case Formats.ext_32:
        this.#payloadBytes = this.#length + 1; // extension type byte
        break;
      default:
        this.#payloadBytes = this.#length;
    }
  }

  #readFormat(format: number): void {
    if (
      format <= Formats.positive_fixint_end ||
      format >= Formats.negative_fixint_start
    ) {
      return;
    }
    if (format <= Formats.fixmap_end) {
      this.#container(2 * (format & 0x0f));
      return;
    }
    if (format <= Formats.fixarray_end) {
      this.#container(format & 0x0f);
      return;
    }
    if (format <= Formats.fixstr_end) {
      this.#payloadBytes = format & 0x1f;
      return;
    }
    switch (format) {
      case Formats.nil:
      case Formats.boolean_false:
      case Formats.boolean_true:
        break;
      case Formats.never_used:
        throw new Error("Invalid MessagePack format 0xc1");
      case Formats.bin_8:
      case Formats.ext_8:
      case Formats.str_8:
        this.#lengthBytes = 1;
        break;
      case Formats.bin_16:
      case Formats.ext_16:
      case Formats.str_16:
      case Formats.array_16:
      case Formats.map_16:
        this.#lengthBytes = 2;
        break;
      case Formats.bin_32:
      case Formats.ext_32:
      case Formats.str_32:
      case Formats.array_32:
      case Formats.map_32:
        this.#lengthBytes = 4;
        break;
      case Formats.uint_8:
      case Formats.int_8:
        this.#payloadBytes = 1;
        break;
      case Formats.uint_16:
      case Formats.int_16:
      case Formats.fixext_1:
        this.#payloadBytes = 2;
        break;
      case Formats.uint_32:
      case Formats.int_32:
      case Formats.float_32:
        this.#payloadBytes = 4;
        break;
      case Formats.uint_64:
      case Formats.int_64:
      case Formats.float_64:
        this.#payloadBytes = 8;
        break;
      case Formats.fixext_2:
        this.#payloadBytes = 3;
        break;
      case Formats.fixext_4:
        this.#payloadBytes = 5;
        break;
      case Formats.fixext_8:
        this.#payloadBytes = 9;
        break;
      case Formats.fixext_16:
        this.#payloadBytes = 17;
        break;
    }
    if (this.#lengthBytes > 0) {
      this.#format = format;
      this.#length = 0;
    }
  }
}

/** A TransformStream that deserializes MessagePack values across chunk boundaries. */
export class DeserializerStream extends TransformStream<Uint8Array, unknown> {
  /**
   * Complete messages are parsed in place. Binary values may reference input
   * chunks, so producers must not reuse those chunks after enqueuing them.
   * @param extensionHandler - Optional handler for custom extension types
   * @param options - Limits for individual messages and nesting depth
   */
  constructor(
    extensionHandler?: (type: number, data: DataReader) => unknown,
    options?: DeserializerStreamOptions,
  ) {
    const maxSize = options?.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE;
    const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
    const mapMode = options?.mapMode ?? "object";
    validateNonNegativeInteger("maxMessageSize", maxSize);
    validateNonNegativeInteger("maxDepth", maxDepth);

    const framer = new MessageFramer(maxSize, maxDepth);
    const decoder = new Decoder();
    let partial: Uint8Array | undefined;
    let partialLength = 0;

    const append = (bytes: Uint8Array, exactSize?: number): void => {
      const needed = partialLength + bytes.length;
      if (!partial || partial.length < needed) {
        let capacity: number;
        if (
          exactSize !== undefined &&
          exactSize >= needed &&
          (maxSize > 0 || exactSize <= MAX_UNBOUNDED_PREALLOC)
        ) {
          capacity = exactSize;
        } else {
          capacity = Math.max(256, needed, (partial?.length ?? 0) * 2);
          if (maxSize > 0) {
            capacity = Math.min(maxSize, capacity);
          }
        }
        const next = new Uint8Array(capacity);
        if (partial) next.set(partial.subarray(0, partialLength));
        partial = next;
      }
      partial.set(bytes, partialLength);
      partialLength = needed;
    };

    const finishPartial = (bytes: Uint8Array): Uint8Array => {
      const current = partial;
      const currentLength = partialLength;
      partial = undefined;
      partialLength = 0;
      if (!current) return bytes;
      const needed = currentLength + bytes.length;
      if (current.length === needed) {
        current.set(bytes, currentLength);
        return current;
      }
      // Allocate an exact-sized buffer so returned binary views do not retain
      // an over-allocated exponential growth buffer.
      const exact = new Uint8Array(needed);
      exact.set(current.subarray(0, currentLength));
      exact.set(bytes, currentLength);
      return exact;
    };

    super({
      transform(chunk, controller) {
        let offset = 0;
        try {
          while (offset < chunk.length) {
            if (!partial && extensionHandler === undefined) {
              // Decode complete values directly when the top-level header fits
              // in the available (and maxSize-bounded) window. A truncated or
              // oversized value falls back to the framer, which enforces
              // maxSize and keeps its place across subsequent chunks.
              let fellBack = false;
              while (offset < chunk.length) {
                const avail = chunk.length - offset;
                const limit =
                  maxSize > 0 && avail > maxSize
                    ? offset + maxSize
                    : chunk.length;
                if (minMessageBytes(chunk, offset) > limit - offset) {
                  fellBack = true;
                  break;
                }
                try {
                  const value = decoder.decode(
                    chunk,
                    offset,
                    limit,
                    undefined,
                    maxDepth,
                    mapMode,
                  );
                  offset = decoder.pos;
                  controller.enqueue(value);
                } catch (error) {
                  if (!(error instanceof IncompleteDataError)) throw error;
                  fellBack = true;
                  break;
                }
              }
              if (!fellBack) {
                return;
              }
            }
            const end = framer.read(chunk, offset);
            const bytes = chunk.subarray(offset, end);
            if (!framer.complete) {
              append(bytes, framer.exactSize);
              return;
            }
            const message = finishPartial(bytes);
            framer.reset();
            controller.enqueue(
              decoder.decode(
                message,
                0,
                message.byteLength,
                extensionHandler,
                maxDepth,
                mapMode,
              ),
            );
            offset = end;
          }
        } finally {
          decoder.clear();
        }
      },
      flush() {
        if (partial) {
          throw new Error(
            "Incomplete MessagePack message at the end of the stream",
          );
        }
      },
    });
  }
}
