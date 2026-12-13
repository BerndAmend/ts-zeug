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
  DataWriter,
  IncompleteDataError,
  intoUint8Array,
  isSharedArrayBuffer,
} from "../helper/mod.ts";

const Formats = {
  positive_fixint_start: 0x00,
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
  negative_fixint_end: 0xff,
} as const;

const Length = {
  bit_8: 2 ** 8 - 1,
  bit_16: 2 ** 16 - 1,
  bit_32: 2 ** 32 - 1,
  max_header_length: 1 + 4,
} as const;

const Extensions = {
  TimeStamp: -1,
} as const;

const MAX_DATE_MS = 8_640_000_000_000_000n;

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
   * Encode non-integer numbers (and `-0`) as 32-bit floats (`float 32`)
   * instead of 64-bit floats (`float 64`). Safe integers are encoded as
   * MessagePack integers, and integers outside the safe integer range use
   * `float 64` to avoid precision loss (default: false).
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
    this.#writer = new DataWriter({
      bufferSize: options?.bufferSize ?? 2048,
      automaticallyExtendBuffer: options?.automaticallyExtendBuffer ?? true,
    });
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
    return this.#writer.getBufferView();
  }

  /**
   * Returns an independent, right-sized copy of the serialized data.
   * @returns A new Uint8Array containing the written data
   */
  getCopy(): Uint8Array {
    return this.#writer.getCopy();
  }

  /**
   * Resets the serializer to write from the beginning of the buffer.
   */
  reset() {
    this.#writer.reset();
  }

  /** Adds a nil (null/undefined) value to the buffer. */
  addNil() {
    this.#addFormat(Formats.nil);
  }

  /**
   * Adds a boolean value to the buffer.
   * @param value - The boolean to serialize
   */
  addBoolean(value: boolean) {
    this.#addFormat(value ? Formats.boolean_true : Formats.boolean_false);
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
    if (num >= 0) {
      if (num <= NumericLimits.positive_fixint_max) {
        this.#writer.addUint8(num); // Formats.positive_fixint
      } else if (num <= NumericLimits.uint_8_max) {
        this.#addFormat(Formats.uint_8);
        this.#writer.addUint8(num);
      } else if (num <= NumericLimits.uint_16_max) {
        this.#addFormat(Formats.uint_16);
        this.#writer.addUint16(num);
      } else if (num <= NumericLimits.uint_32_max) {
        this.#addFormat(Formats.uint_32);
        this.#writer.addUint32(num);
      } else {
        this.#addFormat(Formats.uint_64);
        this.#writer.addUint64(num);
      }
    } else {
      if (num >= NumericLimits.negative_fixint_min) {
        this.#writer.addUint8(
          Formats.negative_fixint_start |
            (num - NumericLimits.negative_fixint_min),
        );
      } else if (num >= NumericLimits.int_8_min) {
        this.#addFormat(Formats.int_8);
        this.#writer.addInt8(num);
      } else if (num >= NumericLimits.int_16_min) {
        this.#addFormat(Formats.int_16);
        this.#writer.addInt16(num);
      } else if (num >= NumericLimits.int_32_min) {
        this.#addFormat(Formats.int_32);
        this.#writer.addInt32(num);
      } else {
        this.#addFormat(Formats.int_64);
        this.#writer.addInt64(num);
      }
    }
  }

  /**
   * Adds a BigInt to the buffer.
   * Values within safe integer range are serialized efficiently as regular integers.
   * @param num - The BigInt to serialize
   */
  addBigInt(num: bigint) {
    if (num < -(2n ** 63n) || num > 2n ** 64n - 1n) {
      throw new Error(
        `BigInt value ${num} is outside the MessagePack 64-bit range`,
      );
    }
    if (
      num >= BigInt(Number.MIN_SAFE_INTEGER) &&
      num <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      this.addInt(Number(num));
    } else if (num >= 0n) {
      this.#addFormat(Formats.uint_64);
      this.#writer.addBigUint64(num);
    } else {
      this.#addFormat(Formats.int_64);
      this.#writer.addBigInt64(num);
    }
  }

  /**
   * Adds a 32-bit float (`float 32`) to the buffer.
   * Safe integers (except `-0`) are serialized as integers for efficiency.
   * @param num - The number to serialize
   */
  addFloat32(num: number): void {
    if (Number.isSafeInteger(num) && !Object.is(num, -0)) {
      this.addInt(num);
      return;
    }
    this.#addFormat(Formats.float_32);
    this.#writer.addFloat32(num);
  }

  /**
   * Adds a 64-bit float (`float 64`) to the buffer.
   * Safe integers (except `-0`) are serialized as integers for efficiency.
   * @param num - The number to serialize
   */
  addFloat64(num: number): void {
    if (Number.isSafeInteger(num) && !Object.is(num, -0)) {
      this.addInt(num);
      return;
    }
    this.#addFormat(Formats.float_64);
    this.#writer.addFloat64(num);
  }

  /**
   * Adds a UTF-8 string to the buffer.
   * @param str - The string to serialize
   * @throws If string length exceeds MessagePack limit (2^32 - 1 bytes)
   */
  addString(str: string) {
    let encoded: Uint8Array;
    if (str.length <= 65_536) {
      // Reuse a scratch buffer for short strings to avoid allocating a
      // temporary Uint8Array per call. Long strings allocate an exact-sized
      // buffer so the serializer does not permanently retain megabytes.
      const maxLength = str.length * 3;
      if (this.#stringScratch.length < maxLength) {
        this.#stringScratch = new Uint8Array(maxLength);
      }
      const { read, written } = Serializer.#textEncoder.encodeInto(
        str,
        this.#stringScratch,
      );
      if (read !== str.length) {
        throw new Error("Couldn't encode the entire string");
      }
      encoded = this.#stringScratch.subarray(0, written);
    } else {
      encoded = Serializer.#textEncoder.encode(str);
    }
    const written = encoded.byteLength;
    if (written > Length.bit_32) {
      throw new Error(`string length exceeds the limit of msgpack: ${written}`);
    }
    this.#writer.ensureBufferSize(written + Length.max_header_length);
    if (written < 32) {
      this.#addFormat(Formats.fixstr_start | written);
    } else if (written <= Length.bit_8) {
      this.#addFormat(Formats.str_8);
      this.#writer.addUint8(written);
    } else if (written <= Length.bit_16) {
      this.#addFormat(Formats.str_16);
      this.#writer.addUint16(written);
    } else {
      this.#addFormat(Formats.str_32);
      this.#writer.addUint32(written);
    }
    this.#writer.addArray(encoded);
  }

  /**
   * Adds binary data to the buffer.
   * @param array - The binary data to serialize
   * @throws If data length exceeds MessagePack limit (2^32 - 1 bytes)
   */
  addBinary(array: ArrayBufferView | ArrayBuffer | SharedArrayBuffer) {
    const data = intoUint8Array(array);
    if (data.byteLength > Length.bit_32) {
      throw new Error(
        `binary length exceeds the limit of msgpack: ${data.byteLength}`,
      );
    }
    this.#writer.ensureBufferSize(data.byteLength + Length.max_header_length);
    if (data.byteLength <= Length.bit_8) {
      this.#addFormat(Formats.bin_8);
      this.#writer.addUint8(data.byteLength);
    } else if (data.byteLength <= Length.bit_16) {
      this.#addFormat(Formats.bin_16);
      this.#writer.addUint16(data.byteLength);
    } else {
      this.#addFormat(Formats.bin_32);
      this.#writer.addUint32(data.byteLength);
    }
    this.#writer.addArray(data);
  }

  /**
   * the number of objects in the map will be 2*lenInObjects (key+value)
   */
  addMapHeader(lenInObjects: number) {
    if (
      !Number.isSafeInteger(lenInObjects) ||
      lenInObjects < 0 ||
      lenInObjects > Length.bit_32
    ) {
      throw new Error(`Invalid map length: ${lenInObjects}`);
    }
    if (lenInObjects < 16) {
      this.#addFormat(Formats.fixmap_start | lenInObjects);
    } else if (lenInObjects <= Length.bit_16) {
      this.#addFormat(Formats.map_16);
      this.#writer.addUint16(lenInObjects);
    } else {
      // the max length of typescript arrays is 2**32-1
      this.#addFormat(Formats.map_32);
      this.#writer.addUint32(lenInObjects);
    }
  }

  /**
   * Adds an array header for a given number of elements.
   * Elements must be added separately after calling this.
   * @param lenInObjects - Number of elements that will follow
   */
  addArrayHeader(lenInObjects: number) {
    if (
      !Number.isSafeInteger(lenInObjects) ||
      lenInObjects < 0 ||
      lenInObjects > Length.bit_32
    ) {
      throw new Error(`Invalid array length: ${lenInObjects}`);
    }
    if (lenInObjects < 16) {
      this.#addFormat(Formats.fixarray_start | lenInObjects);
    } else if (lenInObjects <= Length.bit_16) {
      this.#addFormat(Formats.array_16);
      this.#writer.addUint16(lenInObjects);
    } else {
      // the max length of typescript arrays is 2**32-1
      this.#addFormat(Formats.array_32);
      this.#writer.addUint32(lenInObjects);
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

    const data = intoUint8Array(array);
    if (data.byteLength > Length.bit_32) {
      throw new Error(
        `extension data length exceeds the limit of msgpack: ${data.byteLength}`,
      );
    }
    this.#writer.ensureBufferSize(
      data.byteLength + Length.max_header_length + 1,
    );
    if (data.byteLength === 1) {
      this.#addFormat(Formats.fixext_1);
    } else if (data.byteLength === 2) {
      this.#addFormat(Formats.fixext_2);
    } else if (data.byteLength === 4) {
      this.#addFormat(Formats.fixext_4);
    } else if (data.byteLength === 8) {
      this.#addFormat(Formats.fixext_8);
    } else if (data.byteLength === 16) {
      this.#addFormat(Formats.fixext_16);
    } else if (data.byteLength <= Length.bit_8) {
      this.#addFormat(Formats.ext_8);
      this.#writer.addUint8(data.byteLength);
    } else if (data.byteLength <= Length.bit_16) {
      this.#addFormat(Formats.ext_16);
      this.#writer.addUint16(data.byteLength);
    } else {
      this.#addFormat(Formats.ext_32);
      this.#writer.addUint32(data.byteLength);
    }
    this.#writer.addInt8(typeAsInt8);
    this.#writer.addArray(data);
  }

  /**
   * Adds a Date as a MessagePack timestamp extension.
   * @param date - The Date to serialize
   */
  addDate(date: Date) {
    if (Number.isNaN(date.getTime())) {
      throw new Error("Cannot serialize an invalid Date");
    }
    // The following code ensures nsec is unsigned.
    const msec = date.getTime();
    const baseSec = Math.floor(msec / 1e3);
    const rawNsec = (msec - baseSec * 1e3) * 1e6;
    const nsecInSec = Math.floor(rawNsec / 1e9);
    const sec = baseSec + nsecInSec;
    const nsec = rawNsec - nsecInSec * 1e9;

    const TIMESTAMP32_MAX_SEC = 0x100000000 - 1; // 32-bit unsigned int
    const TIMESTAMP64_MAX_SEC = 0x400000000 - 1; // 34-bit unsigned int

    this.#writer.ensureBufferSize(15);
    if (sec >= 0 && nsec >= 0 && sec <= TIMESTAMP64_MAX_SEC) {
      if (nsec === 0 && sec <= TIMESTAMP32_MAX_SEC) {
        // timestamp 32 (fixext 4)
        this.#addFormat(Formats.fixext_4);
        this.#writer.addInt8(Extensions.TimeStamp);
        this.#writer.addUint32(sec);
      } else {
        // timestamp 64 (fixext 8)
        const secHigh = Math.floor(sec / 0x100000000);
        const secLow = sec >>> 0;
        this.#addFormat(Formats.fixext_8);
        this.#writer.addInt8(Extensions.TimeStamp);
        this.#writer.addUint32(((nsec << 2) | (secHigh & 0x3)) >>> 0);
        this.#writer.addUint32(secLow);
      }
    } else {
      // timestamp 96 (ext 8, length 12)
      this.#addFormat(Formats.ext_8);
      this.#writer.addUint8(12);
      this.#writer.addInt8(Extensions.TimeStamp);
      this.#writer.addUint32(nsec);
      this.#writer.addInt64(sec);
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
    const startPos = this.#writer.pos;
    try {
      this.#add(arg, options);
    } catch (e) {
      this.#writer.pos = startPos;
      throw e;
    }
  }

  #add(arg: unknown, options?: SerializeOptions): void {
    switch (typeof arg) {
      case "string": {
        this.addString(arg);
        return;
      }
      case "number":
        if (Number.isSafeInteger(arg) && !Object.is(arg, -0)) {
          this.addInt(arg);
          return;
        }
        if (
          options?.serializeNumbersAsFloats &&
          (!Number.isInteger(arg) || Object.is(arg, -0))
        ) {
          this.addFloat32(arg);
          return;
        }
        this.addFloat64(arg);
        return;
      case "bigint": {
        this.addBigInt(arg);
        return;
      }
      case "boolean": {
        this.addBoolean(arg);
        return;
      }
      case "symbol":
        throw new Error("Cannot serialize symbol");
      case "undefined": {
        this.addNil();
        return;
      }
      case "object":
        if (arg === null) {
          this.addNil();
          return;
        }
        if (
          arg instanceof ArrayBuffer ||
          isSharedArrayBuffer(arg) ||
          arg instanceof Uint8Array ||
          arg instanceof DataView ||
          (options?.transferTypedArraysAsBinary && ArrayBuffer.isView(arg))
        ) {
          this.addBinary(arg);
          return;
        }
        if (arg instanceof Date) {
          this.addDate(arg);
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
        if (this.#seen.has(arg)) {
          throw new Error("Cannot serialize a cyclic structure");
        }
        this.#seen.add(arg);
        try {
          if (
            Array.isArray(arg) ||
            arg instanceof Int8Array ||
            arg instanceof Uint8ClampedArray ||
            arg instanceof Int16Array ||
            arg instanceof Uint16Array ||
            arg instanceof Int32Array ||
            arg instanceof Uint32Array ||
            arg instanceof BigInt64Array ||
            arg instanceof BigUint64Array ||
            (typeof Float16Array !== "undefined" &&
              arg instanceof Float16Array) ||
            arg instanceof Float32Array ||
            arg instanceof Float64Array
          ) {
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
          {
            const entries = Object.entries(arg);
            this.addMapHeader(entries.length);
            for (const [k, v] of entries) {
              this.#add(k, options);
              this.#add(v, options);
            }
          }
        } finally {
          this.#seen.delete(arg);
        }
        return;
      case "function":
        throw new Error("Cannot serialize function");
    }
  }

  #addFormat(format: number) {
    this.#writer.addUint8(format);
  }

  #writer: DataWriter;
  static #textEncoder = /* @__PURE__ */ new TextEncoder();
  #stringScratch = new Uint8Array(0);
  #seen = new Set<object>();
}

/**
 * Serializes a JavaScript value to MessagePack format.
 * Convenience function that creates a Serializer internally and returns an
 * exact-sized copy.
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
  const s = new Serializer();
  s.add(arg, options);
  return s.getCopy();
}

/**
 * https://github.com/msgpack/msgpack/blob/master/spec.md#timestamp-extension-type
 */
function deserializeTimestampExtension(
  reader: DataReader,
  extensionHandler?: (type: number, data: DataReader) => unknown,
): unknown {
  const validateNsec = (nsec: number) => {
    if (nsec > 999_999_999) {
      throw new Error(
        `Invalid MessagePack timestamp nanoseconds: ${nsec} (must be <= 999999999)`,
      );
    }
  };

  const startPos = reader.pos;
  switch (reader.remainingSize) {
    case 4: {
      const sec = reader.getUint32();
      return new Date(sec * 1e3);
    }
    case 8: {
      const nsec30AndSecHigh2 = reader.getUint32();
      const secLow32 = reader.getUint32();
      const sec = (nsec30AndSecHigh2 & 0x3) * 0x100000000 + secLow32;
      const nsec = nsec30AndSecHigh2 >>> 2;
      validateNsec(nsec);
      return new Date(sec * 1e3 + Math.trunc(nsec / 1e6));
    }
    case 12: {
      const nsec = reader.getUint32();
      const sec = reader.getBigInt64();
      validateNsec(nsec);
      const ms = sec * 1000n + BigInt(Math.trunc(nsec / 1e6));
      if (ms < -MAX_DATE_MS || ms > MAX_DATE_MS) {
        if (extensionHandler !== undefined) {
          reader.pos = startPos;
          return extensionHandler(Extensions.TimeStamp, reader);
        }
        throw new RangeError(
          `MessagePack timestamp (${sec}s, ${nsec}ns) is outside the JavaScript Date range`,
        );
      }
      return new Date(Number(ms));
    }
    default:
      throw new Error(
        `Unexpected timestamp data size (expected [4, 8, 12]) got ${reader.remainingSize}`,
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
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new Error("maxDepth must be a non-negative integer");
  }
  const mapMode = options?.mapMode ?? "object";
  const isStreamReader = buffer instanceof DataReader;
  const reader = isStreamReader ? buffer : new DataReader(buffer);

  let depth = 0;
  const withDepth = <T>(fn: () => T): T => {
    if (depth >= maxDepth) {
      throw new Error(
        `MessagePack nesting exceeds the maximum depth of ${maxDepth}`,
      );
    }
    depth++;
    try {
      return fn();
    } finally {
      depth--;
    }
  };

  const pos = reader.pos;
  const originalLittleEndian = reader.littleEndian;
  reader.littleEndian = false;
  try {
    const handleExtension = (type: number, extReader: DataReader) => {
      if (type === Extensions.TimeStamp) {
        return deserializeTimestampExtension(extReader, extensionHandler);
      }
      if (extensionHandler === undefined) {
        throw new Error(`cannot handle unknown extension ${type}`);
      }
      return extensionHandler(type, extReader);
    };

    const handleArray = (length: number) => {
      // Every element needs at least one byte. Reject absurd lengths before
      // allocating an array so a 5-byte header cannot request a 4-billion
      // element allocation.
      if (length > reader.remainingSize) {
        throw new IncompleteDataError(
          `array length ${length} exceeds the remaining ${reader.remainingSize} bytes`,
        );
      }
      return withDepth(() => {
        const r: unknown[] = new Array<unknown>(length);
        for (let i = 0; i < length; ++i) {
          r[i] = next();
        }
        return r;
      });
    };
    const handleMap = (length: number) => {
      // Every key and value needs at least one byte.
      if (length > Math.floor(reader.remainingSize / 2)) {
        throw new IncompleteDataError(
          `map length ${length} exceeds the remaining ${reader.remainingSize} bytes`,
        );
      }
      return withDepth(() => {
        if (mapMode === "map") {
          const result = new Map<unknown, unknown>();
          for (let i = 0; i < length; ++i) {
            result.set(next(), next());
          }
          return result;
        }
        if (mapMode === "object") {
          const result: Record<string | number, unknown> = {};
          for (let i = 0; i < length; ++i) {
            const key = next();
            if (typeof key !== "string" && typeof key !== "number") {
              throw new Error(
                `map key must be string or number, got ${typeof key}`,
              );
            }
            const value = next();
            setMapObjectProperty(result, key, value);
          }
          return result;
        }
        const entries: [unknown, unknown][] = [];
        for (let i = 0; i < length; ++i) {
          entries.push([next(), next()]);
        }
        const result: Record<string | number, unknown> = {};
        for (const [key, value] of entries) {
          if (typeof key !== "string" && typeof key !== "number") {
            return new Map(entries);
          }
          setMapObjectProperty(result, key, value);
        }
        return result;
      });
    };

    const next = () => {
      const format = reader.getUint8();
      // Formats.positive_fixint
      if (format <= Formats.positive_fixint_end) {
        return format;
      }
      // Formats.negative_fixint
      if (format >= Formats.negative_fixint_start) {
        return (format & 0b1_1111) + NumericLimits.negative_fixint_min;
      }

      // Formats.fixmap:
      if ((format & 0b1111_0000) === Formats.fixmap_start) {
        return handleMap(format & 0b1111);
      }

      // Formats.fixarray:
      if ((format & 0b1111_0000) === Formats.fixarray_start) {
        return handleArray(format & 0b1111);
      }

      if ((format & 0b1110_0000) === Formats.fixstr_start) {
        return reader.getUTF8String(format & 0b1_1111);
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
          return reader.getUint8Array(reader.getUint8());
        case Formats.bin_16:
          return reader.getUint8Array(reader.getUint16());
        case Formats.bin_32:
          return reader.getUint8Array(reader.getUint32());
        case Formats.ext_8: {
          const length = reader.getUint8();
          const type = reader.getInt8();
          return handleExtension(type, reader.getDataReader(length));
        }
        case Formats.ext_16: {
          const length = reader.getUint16();
          const type = reader.getInt8();
          return handleExtension(type, reader.getDataReader(length));
        }
        case Formats.ext_32: {
          const length = reader.getUint32();
          const type = reader.getInt8();
          return handleExtension(type, reader.getDataReader(length));
        }
        case Formats.float_32:
          return reader.getFloat32();
        case Formats.float_64:
          return reader.getFloat64();
        case Formats.uint_8:
          return reader.getUint8();
        case Formats.uint_16:
          return reader.getUint16();
        case Formats.uint_32:
          return reader.getUint32();
        case Formats.uint_64:
          return reader.getBigUintOrUint64();
        case Formats.int_8:
          return reader.getInt8();
        case Formats.int_16:
          return reader.getInt16();
        case Formats.int_32:
          return reader.getInt32();
        case Formats.int_64:
          return reader.getBigIntOrInt64();
        case Formats.fixext_1:
          return handleExtension(reader.getInt8(), reader.getDataReader(1));
        case Formats.fixext_2:
          return handleExtension(reader.getInt8(), reader.getDataReader(2));
        case Formats.fixext_4:
          return handleExtension(reader.getInt8(), reader.getDataReader(4));
        case Formats.fixext_8:
          return handleExtension(reader.getInt8(), reader.getDataReader(8));
        case Formats.fixext_16:
          return handleExtension(reader.getInt8(), reader.getDataReader(16));
        case Formats.str_8:
          return reader.getUTF8String(reader.getUint8());
        case Formats.str_16:
          return reader.getUTF8String(reader.getUint16());
        case Formats.str_32:
          return reader.getUTF8String(reader.getUint32());
        case Formats.array_16:
          return handleArray(reader.getUint16());
        case Formats.array_32:
          return handleArray(reader.getUint32());
        case Formats.map_16:
          return handleMap(reader.getUint16());
        case Formats.map_32:
          return handleMap(reader.getUint32());
      }
    };

    const result = next();
    if (!isStreamReader && reader.hasMoreData) {
      throw new Error(
        `Unexpected trailing bytes after MessagePack value (${reader.remainingSize} remaining)`,
      );
    }
    return result;
  } catch (e) {
    reader.pos = pos;
    throw e;
  } finally {
    reader.littleEndian = originalLittleEndian;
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
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- The loop bounds offset to the chunk.
        const byte = chunk[offset++]!;
        if (this.#lengthBytes > 0) {
          this.#length = this.#length * 256 + byte;
          this.#lengthBytes--;
          if (this.#lengthBytes === 0) {
            this.#readLength();
            this.#checkMinSize(this.#size + (offset - start));
          }
        } else {
          const parent = this.#items.length - 1;
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- An incomplete frame has a parent entry.
          this.#items[parent] = this.#items[parent]! - 1;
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
    if (!this.complete && this.#maxSize > 0 && this.#size === this.#maxSize) {
      throw new Error(
        `MessagePack message exceeds the configured maximum of ${this.#maxSize} bytes`,
      );
    }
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
    )
      return;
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
    if (!Number.isInteger(maxSize) || maxSize < 0) {
      throw new Error("maxMessageSize must be a non-negative integer");
    }
    if (!Number.isInteger(maxDepth) || maxDepth < 0) {
      throw new Error("maxDepth must be a non-negative integer");
    }

    const framer = new MessageFramer(maxSize, maxDepth);
    const decodeOptions: DeserializeOptions = { maxDepth, mapMode };
    let partial: Uint8Array | undefined;
    let partialLength = 0;

    const append = (bytes: Uint8Array): void => {
      const needed = partialLength + bytes.length;
      if (!partial || partial.length < needed) {
        const capacity = Math.max(256, needed, (partial?.length ?? 0) * 2);
        const next = new Uint8Array(
          maxSize === 0 ? capacity : Math.min(maxSize, capacity),
        );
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
        while (offset < chunk.length) {
          if (!partial && extensionHandler === undefined) {
            // Decode complete values directly. A split value falls back to
            // the framer, which keeps its place across subsequent chunks.
            const reader = new DataReader(
              chunk.subarray(
                offset,
                maxSize === 0 ? undefined : offset + maxSize,
              ),
            );
            try {
              const value = deserialize(reader, undefined, decodeOptions);
              controller.enqueue(value);
              offset += reader.pos;
              continue;
            } catch (error) {
              if (!(error instanceof IncompleteDataError)) throw error;
            }
          }
          const end = framer.read(chunk, offset);
          const bytes = chunk.subarray(offset, end);
          if (!framer.complete) {
            append(bytes);
            return;
          }
          const message = finishPartial(bytes);
          framer.reset();
          controller.enqueue(
            deserialize(message, extensionHandler, decodeOptions),
          );
          offset = end;
        }
      },
      flush() {
        if (partial)
          throw new Error(
            "Incomplete MessagePack message at the end of the stream",
          );
      },
    });
  }
}
