/**
 * A codec converts a value between its wire form, as JSON has it, and its
 * TypeScript form. A value whose shape does not match the codec is kept as
 * it is.
 */
export interface Codec {
  /**
   * Converts a wire value. `source` is the source text of a number whose
   * value JSON.parse could not hold exactly.
   */
  decode(value: unknown, source?: string): unknown;
  /**
   * Converts a TypeScript value to its wire form.
   */
  encode(value: unknown): unknown;
}

/**
 * A codec, or a function that returns one, so codecs can form cycles.
 */
export type CodecRef = Codec | (() => Codec);

/**
 * An entry of an object codec: the wire name of a key, its field name when
 * it is renamed, and the codec of its value when the value is converted.
 */
export type Entry =
  | readonly [wire: string, field: string]
  | readonly [wire: string, field: string | null, codec: CodecRef];

function resolve(ref: CodecRef): Codec {
  return typeof ref === 'function' ? ref() : ref;
}

type Record = { [key: string]: unknown };

/**
 * Reports whether value is a plain object, as JSON.parse creates them.
 */
export function isRecord(value: unknown): value is Record {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Sets a key of a new object, including one named `__proto__`.
 */
export function set(target: Record, key: string, value: unknown): void {
  if (key === '__proto__') {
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

// The source text of the numbers that JSON.parse could not hold exactly, by
// the object or array they are in and their key.
const sources = new WeakMap<object, Map<string, string>>();

function sourceOf(holder: object, key: string): string | undefined {
  return sources.get(holder)?.get(key);
}

type Reviver = (this: object, key: string, value: unknown, context?: { source?: string }) => unknown;

const recordSource: Reviver = function (key, value, context) {
  const source = context?.source;
  if (typeof value === 'number' && !Number.isSafeInteger(value) && source !== undefined && /^-?\d+$/.test(source)) {
    let keys = sources.get(this);
    if (keys === undefined) {
      keys = new Map();
      sources.set(this, keys);
    }
    keys.set(key, source);
  }
  return value;
};

const parseWithReviver = JSON.parse as (text: string, reviver: Reviver) => unknown;

/**
 * Parses JSON, and keeps the source text of integers too large for a number,
 * so that `int64` decodes them exactly.
 */
export function parse(text: string): unknown {
  // An integer that a number cannot hold has at least 16 digits.
  if (!/\d{16}/.test(text)) {
    return JSON.parse(text);
  }
  return parseWithReviver(text, recordSource);
}

type Table = Map<string, readonly [key: string, codec: Codec | undefined]>;

class ObjectCodec implements Codec {
  readonly #entries: readonly Entry[];
  #decodeTable: Table | undefined;
  #encodeTable: Table | undefined;

  constructor(entries: readonly Entry[]) {
    this.#entries = entries;
  }

  #table(decode: boolean): Table {
    const table: Table = new Map();
    for (const [wire, field, codec] of this.#entries) {
      const resolved = codec === undefined ? undefined : resolve(codec);
      if (decode) {
        table.set(wire, [field ?? wire, resolved]);
      } else {
        table.set(field ?? wire, [wire, resolved]);
      }
    }
    return table;
  }

  decode(value: unknown): unknown {
    if (!isRecord(value)) {
      return value;
    }
    this.#decodeTable ??= this.#table(true);
    return convert(value, this.#decodeTable, true);
  }

  encode(value: unknown): unknown {
    if (!isRecord(value)) {
      return value;
    }
    this.#encodeTable ??= this.#table(false);
    return convert(value, this.#encodeTable, false);
  }
}

function convert(value: Record, table: Table, decode: boolean): Record {
  const out: Record = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    const entry = table.get(key);
    if (entry === undefined) {
      set(out, key, item);
      continue;
    }
    const [name, codec] = entry;
    if (codec === undefined || item === undefined || item === null) {
      set(out, name, item);
    } else if (decode) {
      set(out, name, codec.decode(item, sourceOf(value, key)));
    } else {
      set(out, name, codec.encode(item));
    }
  }
  return out;
}

/**
 * Returns the codec of an object, with an entry for each key that is renamed
 * or whose value is converted. Other keys are kept as they are.
 */
export function object(entries: readonly Entry[]): Codec {
  return new ObjectCodec(entries);
}

/**
 * Returns the codec of an array, which converts its items.
 */
export function array(items: CodecRef): Codec {
  return {
    decode(value) {
      if (!Array.isArray(value)) {
        return value;
      }
      const codec = resolve(items);
      return value.map((item: unknown, i) => (item === null ? item : codec.decode(item, sourceOf(value, String(i)))));
    },
    encode(value) {
      if (!Array.isArray(value)) {
        return value;
      }
      const codec = resolve(items);
      return value.map((item: unknown) => (item === null || item === undefined ? item : codec.encode(item)));
    },
  };
}

/**
 * Returns the codec of a map, which converts its values and keeps its keys.
 */
export function map(values: CodecRef): Codec {
  return {
    decode(value) {
      if (!isRecord(value)) {
        return value;
      }
      const codec = resolve(values);
      const out: Record = {};
      for (const key of Object.keys(value)) {
        const item = value[key];
        set(out, key, item === null ? item : codec.decode(item, sourceOf(value, key)));
      }
      return out;
    },
    encode(value) {
      if (!isRecord(value)) {
        return value;
      }
      const codec = resolve(values);
      const out: Record = {};
      for (const key of Object.keys(value)) {
        const item = value[key];
        set(out, key, item === null || item === undefined ? item : codec.encode(item));
      }
      return out;
    },
  };
}

function every(members: readonly CodecRef[]): Codec {
  return {
    decode(value, source) {
      for (const member of members) {
        value = resolve(member).decode(value, source);
      }
      return value;
    },
    encode(value) {
      for (const member of members) {
        value = resolve(member).encode(value);
      }
      return value;
    },
  };
}

/**
 * Returns the codec of a union. Each member's codec converts the parts of
 * the value it knows, and keeps the rest.
 */
export function union(members: readonly CodecRef[]): Codec {
  return every(members);
}

/**
 * Returns the codec of an intersection, which converts the value with the
 * codec of each member.
 */
export function intersection(members: readonly CodecRef[]): Codec {
  return every(members);
}

/**
 * Returns the codec of a union that a property discriminates: the codec of
 * the member that the property's value names. `wire` and `field` are the
 * property's names, with `field` null when it is not renamed.
 */
export function discriminated(
  wire: string,
  field: string | null,
  cases: { readonly [value: string]: CodecRef },
): Codec {
  const pick = (value: unknown): Codec | undefined => {
    const key = String(value);
    return Object.hasOwn(cases, key) ? resolve(cases[key]!) : undefined;
  };
  return {
    decode(value, source) {
      if (!isRecord(value)) {
        return value;
      }
      const codec = pick(value[wire]);
      return codec === undefined ? value : codec.decode(value, source);
    },
    encode(value) {
      if (!isRecord(value)) {
        return value;
      }
      const codec = pick(value[field ?? wire]);
      return codec === undefined ? value : codec.encode(value);
    },
  };
}

// attempt returns the result of fn, or fallback when the value is not in the
// form fn expects. A missing global, such as Temporal, is still thrown.
function attempt(fn: () => unknown, fallback: unknown): unknown {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ReferenceError) {
      throw e;
    }
    return fallback;
  }
}

function toText(value: unknown): unknown {
  // oxlint-disable-next-line typescript/no-base-to-string -- A Temporal value prints as its ISO 8601 string.
  return typeof value === 'object' && value !== null ? String(value) : value;
}

/**
 * Converts a `date-time` string and a Temporal.Instant.
 */
export const instant: Codec = {
  decode: (value) => (typeof value === 'string' ? attempt(() => Temporal.Instant.from(value), value) : value),
  encode: toText,
};

/**
 * Converts a `date` string and a Temporal.PlainDate.
 */
export const date: Codec = {
  decode: (value) => (typeof value === 'string' ? attempt(() => Temporal.PlainDate.from(value), value) : value),
  encode: toText,
};

/**
 * Returns the base64 encoding of bytes.
 */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Converts a `byte` string, in base64, and a Uint8Array.
 */
export const bytes: Codec = {
  decode: (value) => (typeof value === 'string' ? attempt(() => fromBase64(value), value) : value),
  encode: (value) => (value instanceof Uint8Array ? toBase64(value) : value),
};

type WithRawJSON = { rawJSON: (text: string) => unknown };
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript's lib doesn't declare JSON.rawJSON yet.
const rawJSON = (JSON as unknown as WithRawJSON).rawJSON;

/**
 * Converts an `int64` number and a bigint, without losing digits.
 */
export const int64: Codec = {
  decode: (value, source) => (typeof value === 'number' && Number.isInteger(value) ? BigInt(source ?? value) : value),
  encode: (value) => (typeof value === 'bigint' ? rawJSON(value.toString()) : value),
};
