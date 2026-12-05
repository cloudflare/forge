// Zero-copy `forge:plugin/forge@0.6.0` WIT host adapter backed directly by
// the flat Cap'n-Proto-style binary `RESULT_ARENA` in `wasm.memory`.
//
// `packages/forge/src/plugin.ts` imports `type * as host from 'forge:plugin/forge@0.6.0'`.
// `ZeroCopyArenaView.toHostForge()` exposes the exact `host.Forge` record shape with
// lazy index-backed arrays so `@cloudflare/forge/plugin` and `@cloudflare/forge/ts` run
// in the browser with zero eager deserialization and 100% parity with the WIT component host.

export type GroupId = number;
export type MethodId = number;
export type ModelId = number;
export type TypeId = number;
export type Name = string[];
export type Json = string;
export type Extensions = [string, Json][];
export type Availability = 'alpha' | 'beta' | 'preview' | 'generally-available' | 'deprecated';
export type Number =
  | 'int'
  | 'int8'
  | 'int16'
  | 'int32'
  | 'int64'
  | 'uint8'
  | 'uint16'
  | 'uint32'
  | 'uint64'
  | 'float'
  | 'double';
export type HttpMethod =
  | { tag: 'get' }
  | { tag: 'put' }
  | { tag: 'post' }
  | { tag: 'delete' }
  | { tag: 'options' }
  | { tag: 'head' }
  | { tag: 'patch' }
  | { tag: 'trace' }
  | { tag: 'query' }
  | { tag: 'connect' }
  | { tag: 'other'; val: string };
export type Location = { tag: 'path' } | { tag: 'query'; val: boolean };
export type Scalar =
  | { tag: 'unknown' }
  | { tag: 'null' }
  | { tag: 'boolean' }
  | { tag: 'string' }
  | { tag: 'uuid' }
  | { tag: 'date-time' }
  | { tag: 'date' }
  | { tag: 'bytes' }
  | { tag: 'binary' }
  | { tag: 'number'; val: Number };
export type EnumValue =
  | { tag: 'string'; val: string }
  | { tag: 'number'; val: number }
  | { tag: 'boolean'; val: boolean };
export interface ForgeInfo {
  version: string;
  description: string;
  baseUrl: string;
  extensions: [string, Json][];
}
export interface ForgeCounts {
  groups: number;
  methods: number;
  models: number;
  types: number;
}
export interface GroupInfo {
  name: Name;
  description: string;
  path: Uint32Array;
  parent?: GroupId | undefined;
  children: Uint32Array;
  methods: Uint32Array;
  models: Uint32Array;
}
export interface ContentInfo {
  mediaType: string;
  ty: TypeId;
  description: string;
  extensions: [string, Json][];
}
export interface BodyInfo {
  required: boolean;
  description: string;
  contents: ContentInfo[];
  json?: number | undefined;
  extensions: [string, Json][];
}
export interface ResponseInfo {
  status: string;
  description: string;
  contents: ContentInfo[];
  json?: number | undefined;
  extensions: [string, Json][];
}
export interface MethodInfo {
  name: Name;
  group: GroupId;
  httpMethod: HttpMethod;
  path: string;
  summary: string;
  description: string;
  deprecated: boolean;
  availability?: Availability | undefined;
  hidden: boolean;
  confirmation?: string | undefined;
  request?: TypeId | undefined;
  params?: TypeId | undefined;
  locations: Location[];
  headers?: TypeId | undefined;
  body?: BodyInfo | undefined;
  responses: ResponseInfo[];
  errors: ResponseInfo[];
  extensions: [string, Json][];
}
export interface ModelInfo {
  schemaName: string;
  name: Name;
  group: GroupId;
  description: string;
  deprecated: boolean;
  ty: TypeId;
  extensions: [string, Json][];
}
export interface FieldInfo {
  wireName: string;
  name: Name;
  ty: TypeId;
  required: boolean;
  deprecated: boolean;
  readOnly: boolean;
  sensitive: boolean;
  description: string;
  default?: Json | undefined;
  extensions: [string, Json][];
}
export interface ArrayInfo {
  elem: TypeId;
  minItems?: bigint | undefined;
  maxItems?: bigint | undefined;
}
export interface ObjectInfo {
  fields: FieldInfo[];
  extra?: TypeId | undefined;
}
export interface DiscriminatorInfo {
  wireName: string;
  name: Name;
  cases: [string, TypeId][];
  default?: ModelId | undefined;
}
export interface UnionInfo {
  exclusive: boolean;
  members: Uint32Array;
  discriminator?: DiscriminatorInfo | undefined;
}
export type TypeInfo =
  | { tag: 'scalar'; val: Scalar }
  | { tag: 'enum'; val: EnumValue[] }
  | { tag: 'array'; val: ArrayInfo }
  | { tag: 'object'; val: ObjectInfo }
  | { tag: 'union'; val: UnionInfo }
  | { tag: 'intersection'; val: Uint32Array }
  | { tag: 'model'; val: ModelId };
export interface Forge {
  info: ForgeInfo;
  groupOrder: Uint32Array;
  groups: GroupInfo[];
  methods: MethodInfo[];
  models: ModelInfo[];
  types: TypeInfo[];
}
export interface File {
  path: string;
  content: Uint8Array;
}

import type * as witHost from './arena_host.ts';
export const ARENA_MAGIC = 0x4652_4731; // "FRG1"
export const ARENA_VERSION = 3;
export const NODES_MAGIC = 0x4e4f_4431; // "NOD1"
export const HEADER_WORDS = 54;
export const HEADER_BYTES = HEADER_WORDS * 4;
export const NONE_U32 = 0xffff_ffff;

export const FLAG_OK_FORGE = 1 << 0;
export const FLAG_PLUGIN_OK = 1 << 1;
export const FLAG_BASELINE_LOADED = 1 << 2;
export const FLAG_PATCHED_INTO_BASELINE = 1 << 3;

export const NODE_KIND_LABELS: Record<number, string> = {
  0: 'None',
  1: 'Full OpenAPI Spec',
  2: 'Service Bundle (x-public-prefix)',
  3: 'Partial OpenAPI (paths/schemas/commands)',
  4: 'Path Item Map',
  5: 'Single Path Item',
  6: 'Single Operation',
  7: 'Schema Map',
  8: 'Single Schema',
};

export const GROUP_STRIDE = 13;
export const METHOD_STRIDE = 23;
export const MODEL_STRIDE = 11;
export const TYPE_STRIDE = 6;
export const FIELD_STRIDE = 12;
export const BODY_STRIDE = 8;
export const RESPONSE_STRIDE = 9;
export const CONTENT_STRIDE = 7;
export const DISCRIMINATOR_STRIDE = 7;
export const ENUM_VALUE_STRIDE = 3;
export const KV_STRIDE = 5;
export const FILE_STRIDE = 9;
export const DIAGNOSTIC_STRIDE = 9;

const utf8Decoder = new TextDecoder();

const HTTP_METHODS_BY_TAG: ReadonlyArray<witHost.HttpMethod> = [
  { tag: 'get' },
  { tag: 'put' },
  { tag: 'post' },
  { tag: 'delete' },
  { tag: 'options' },
  { tag: 'head' },
  { tag: 'patch' },
  { tag: 'trace' },
  { tag: 'query' },
  { tag: 'connect' },
];

const AVAILABILITIES_BY_BITS: ReadonlyArray<witHost.Availability | null> = [
  null,
  'alpha',
  'beta',
  'preview',
  'generally-available',
  'deprecated',
];

const NUMBER_BY_TAG: ReadonlyArray<witHost.Number> = [
  'int',
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'float',
  'double',
];

export class ZeroCopyArenaView {
  readonly words: Uint32Array;
  readonly utf8Bytes: Uint8Array;
  readonly arenaId: bigint;
  readonly u32ListOff: number;
  readonly utf8ByteOffset: number;

  constructor(buffer: ArrayBufferLike, byteOffset: number, byteLen: number, arenaId: bigint) {
    if (byteLen < HEADER_BYTES) {
      throw new Error(`Truncated RESULT_ARENA (${byteLen} bytes < ${HEADER_BYTES})`);
    }
    this.words = new Uint32Array(buffer, byteOffset, byteLen >>> 2);
    if (this.words[0] !== ARENA_MAGIC || this.words[1] !== ARENA_VERSION) {
      throw new Error(
        `Invalid RESULT_ARENA header: magic=0x${(this.words[0] ?? 0).toString(16)} version=${this.words[1] ?? 0}`,
      );
    }
    this.arenaId = arenaId;
    this.u32ListOff = this.words[42]!;
    this.utf8ByteOffset = this.words[44]!;
    const utf8ByteLen = this.words[45]!;
    this.utf8Bytes = new Uint8Array(buffer, byteOffset + this.utf8ByteOffset, utf8ByteLen);
  }

  readStr(off: number, len: number): string {
    if (len === 0 || off === NONE_U32) {
      return '';
    }
    return utf8Decoder.decode(this.utf8Bytes.subarray(off, off + len));
  }

  readNameWords(off: number, len: number): string[] {
    if (len === 0 || off === NONE_U32) {
      return [];
    }
    return utf8Decoder.decode(this.utf8Bytes.subarray(off, off + len)).split(' ');
  }

  readU32Slice(start: number, len: number): Uint32Array {
    if (len === 0) {
      return new Uint32Array(0);
    }
    const base = this.u32ListOff + start;
    return this.words.subarray(base, base + len);
  }

  tableOff(tableIdx: number): number {
    return this.words[16 + tableIdx * 2]!;
  }

  tableCount(tableIdx: number): number {
    return this.words[16 + tableIdx * 2 + 1]!;
  }

  private readExtensions(extStart: number, extLen: number): [string, string][] {
    if (extLen === 0) {
      return [];
    }
    const extensions: [string, string][] = [];
    const kvBase = this.tableOff(10);
    const w = this.words;
    for (let i = 0; i < extLen; i++) {
      const kb = kvBase + (extStart + i) * KV_STRIDE;
      extensions.push([this.readStr(w[kb]!, w[kb + 1]!), this.readStr(w[kb + 2]!, w[kb + 3]!)]);
    }
    return extensions;
  }

  getGroup(groupId: number): witHost.GroupInfo {
    const base = this.tableOff(0) + groupId * GROUP_STRIDE;
    const w = this.words;
    const parentId = w[base + 12]!;
    return {
      name: this.readNameWords(w[base]!, w[base + 1]!),
      description: this.readStr(w[base + 2]!, w[base + 3]!),
      path: this.readU32Slice(w[base + 4]!, w[base + 5]!),
      parent: parentId === NONE_U32 ? undefined : parentId,
      children: this.readU32Slice(w[base + 6]!, w[base + 7]!),
      methods: this.readU32Slice(w[base + 8]!, w[base + 9]!),
      models: this.readU32Slice(w[base + 10]!, w[base + 11]!),
    };
  }
  private readContentsList(start: number, len: number): witHost.ContentInfo[] {
    const out: witHost.ContentInfo[] = [];
    const tableBase = this.tableOff(7);
    const w = this.words;
    for (let i = 0; i < len; i++) {
      const b = tableBase + (start + i) * CONTENT_STRIDE;
      out.push({
        mediaType: this.readStr(w[b]!, w[b + 1]!),
        ty: w[b + 2]!,
        description: this.readStr(w[b + 3]!, w[b + 4]!),
        extensions: this.readExtensions(w[b + 5]!, w[b + 6]!),
      });
    }
    return out;
  }

  private readBody(bodyId: number): witHost.BodyInfo {
    const b = this.tableOff(5) + bodyId * BODY_STRIDE;
    const w = this.words;
    const flags = w[b]!;
    const jsonIdx = w[b + 5]!;
    return {
      required: (flags & 1) !== 0,
      description: this.readStr(w[b + 1]!, w[b + 2]!),
      contents: this.readContentsList(w[b + 3]!, w[b + 4]!),
      json: jsonIdx === NONE_U32 ? undefined : jsonIdx,
      extensions: this.readExtensions(w[b + 6]!, w[b + 7]!),
    };
  }

  private readResponses(start: number, len: number): witHost.ResponseInfo[] {
    const out: witHost.ResponseInfo[] = [];
    const tableBase = this.tableOff(6);
    const w = this.words;
    for (let i = 0; i < len; i++) {
      const b = tableBase + (start + i) * RESPONSE_STRIDE;
      const jsonIdx = w[b + 6]!;
      out.push({
        status: this.readStr(w[b]!, w[b + 1]!),
        description: this.readStr(w[b + 2]!, w[b + 3]!),
        contents: this.readContentsList(w[b + 4]!, w[b + 5]!),
        json: jsonIdx === NONE_U32 ? undefined : jsonIdx,
        extensions: this.readExtensions(w[b + 7]!, w[b + 8]!),
      });
    }
    return out;
  }

  getMethod(methodId: number): witHost.MethodInfo {
    const b = this.tableOff(1) + methodId * METHOD_STRIDE;
    const w = this.words;
    const verbAndFlags = w[b + 3]!;
    const verbTag = verbAndFlags & 0xff;
    const flags = verbAndFlags >>> 8;
    const availBits = flags & 0x07;
    const deprecated = (flags & (1 << 3)) !== 0;
    const hidden = (flags & (1 << 4)) !== 0;
    const hasConfirmation = (flags & (1 << 5)) !== 0;

    const httpMethod: witHost.HttpMethod =
      verbTag < 10 ? HTTP_METHODS_BY_TAG[verbTag]! : { tag: 'other', val: this.readStr(w[b + 4]!, w[b + 5]!) };
    const reqTyId = w[b + 14]!;
    const headersTyId = w[b + 15]!;
    const bodyId = w[b + 16]!;
    const respStart = w[b + 17]!;
    const respAndErrLen = w[b + 18]!;
    const respLen = respAndErrLen & 0xffff;
    const errLen = respAndErrLen >>> 16;
    const errStart = w[b + 19]!;
    const extStart = w[b + 20]!;
    const extLen = w[b + 21]!;
    const paramsTyId = w[b + 22]!;
    const extensions = this.readExtensions(extStart, extLen);
    return {
      name: this.readNameWords(w[b]!, w[b + 1]!),
      group: w[b + 2]!,
      httpMethod,
      path: this.readStr(w[b + 6]!, w[b + 7]!),
      summary: this.readStr(w[b + 8]!, w[b + 9]!),
      description: this.readStr(w[b + 10]!, w[b + 11]!),
      deprecated,
      availability: AVAILABILITIES_BY_BITS[availBits] ?? undefined,
      hidden,
      confirmation: hasConfirmation ? this.readStr(w[b + 12]!, w[b + 13]!) : undefined,
      request: reqTyId === NONE_U32 ? undefined : reqTyId,
      params: paramsTyId === NONE_U32 ? undefined : paramsTyId,
      locations: paramsTyId === NONE_U32 ? [] : this.readParamsLocations(paramsTyId),
      headers: headersTyId === NONE_U32 ? undefined : headersTyId,
      body: bodyId === NONE_U32 ? undefined : this.readBody(bodyId),
      responses: this.readResponses(respStart, respLen),
      errors: this.readResponses(errStart, errLen),
      extensions,
    };
  }

  private readParamsLocations(objectTypeId: number): witHost.Location[] {
    const b = this.tableOff(3) + objectTypeId * TYPE_STRIDE;
    const w = this.words;
    if (w[b] !== 3) {
      return [];
    }
    const fieldsStart = w[b + 2]!;
    const fieldsLen = w[b + 3]!;
    const fBase = this.tableOff(4);
    const locations: witHost.Location[] = [];
    for (let i = 0; i < fieldsLen; i++) {
      const fb = fBase + (fieldsStart + i) * FIELD_STRIDE;
      const locBits = (w[fb + 5]! >>> 4) & 0x07;
      if (locBits === 1) {
        locations.push({ tag: 'path' });
      } else if (locBits === 2) {
        locations.push({ tag: 'query', val: false });
      } else if (locBits === 3) {
        locations.push({ tag: 'query', val: true });
      }
    }
    return locations;
  }

  getModel(modelId: number): witHost.ModelInfo {
    const b = this.tableOff(2) + modelId * MODEL_STRIDE;
    const w = this.words;
    return {
      schemaName: this.readStr(w[b]!, w[b + 1]!),
      name: this.readNameWords(w[b + 2]!, w[b + 3]!),
      group: w[b + 4]!,
      description: this.readStr(w[b + 5]!, w[b + 6]!),
      deprecated: (w[b + 8]! & 1) !== 0,
      ty: w[b + 7]!,
      extensions: this.readExtensions(w[b + 9]!, w[b + 10]!),
    };
  }
  getType(typeId: number): witHost.TypeInfo {
    const b = this.tableOff(3) + typeId * TYPE_STRIDE;
    const w = this.words;
    const kind = w[b]!;
    switch (kind) {
      case 0: {
        const tagAndNum = w[b + 1]!;
        const scalarTag = tagAndNum & 0xff;
        const numTag = tagAndNum >>> 8;
        switch (scalarTag) {
          case 0:
            return { tag: 'scalar', val: { tag: 'unknown' } };
          case 1:
            return { tag: 'scalar', val: { tag: 'null' } };
          case 2:
            return { tag: 'scalar', val: { tag: 'boolean' } };
          case 3:
            return { tag: 'scalar', val: { tag: 'string' } };
          case 4:
            return { tag: 'scalar', val: { tag: 'uuid' } };
          case 5:
            return { tag: 'scalar', val: { tag: 'date-time' } };
          case 6:
            return { tag: 'scalar', val: { tag: 'date' } };
          case 7:
            return { tag: 'scalar', val: { tag: 'bytes' } };
          case 8:
            return { tag: 'scalar', val: { tag: 'binary' } };
          case 9:
            return {
              tag: 'scalar',
              val: { tag: 'number', val: NUMBER_BY_TAG[numTag] ?? 'double' },
            };
          default:
            return { tag: 'scalar', val: { tag: 'unknown' } };
        }
      }
      case 1: {
        // `arena.rs` encodes Enum as `[1, 0, start, len, 0, 0]`.
        const start = w[b + 2]!;
        const len = w[b + 3]!;
        const evBase = this.tableOff(9);
        const vals: witHost.EnumValue[] = [];
        for (let i = 0; i < len; i++) {
          const eb = evBase + (start + i) * ENUM_VALUE_STRIDE;
          const evTag = w[eb]!;
          const str = this.readStr(w[eb + 1]!, w[eb + 2]!);
          if (evTag === 0) {
            vals.push({ tag: 'string', val: str });
          } else if (evTag === 1) {
            vals.push({ tag: 'number', val: Number(str) });
          } else {
            vals.push({ tag: 'boolean', val: str === 'true' });
          }
        }
        return { tag: 'enum', val: vals };
      }
      case 2: {
        const elem = w[b + 1]!;
        const minItems = w[b + 2]!;
        const maxItems = w[b + 3]!;
        return {
          tag: 'array',
          val: {
            elem,
            minItems: minItems === NONE_U32 ? undefined : BigInt(minItems),
            maxItems: maxItems === NONE_U32 ? undefined : BigInt(maxItems),
          },
        };
      }
      case 3: {
        const fieldsStart = w[b + 2]!;
        const fieldsLen = w[b + 3]!;
        const extraTyId = w[b + 4]!;
        const fBase = this.tableOff(4);
        const fields: witHost.FieldInfo[] = [];
        for (let i = 0; i < fieldsLen; i++) {
          const fb = fBase + (fieldsStart + i) * FIELD_STRIDE;
          const flags = w[fb + 5]!;
          const defOff = w[fb + 8]!;
          const defLen = w[fb + 9]!;
          fields.push({
            wireName: this.readStr(w[fb]!, w[fb + 1]!),
            name: this.readNameWords(w[fb + 2]!, w[fb + 3]!),
            ty: w[fb + 4]!,
            required: (flags & 1) !== 0,
            deprecated: (flags & 2) !== 0,
            readOnly: (flags & 4) !== 0,
            sensitive: (flags & 8) !== 0,
            description: this.readStr(w[fb + 6]!, w[fb + 7]!),
            default: defOff === NONE_U32 ? undefined : this.readStr(defOff, defLen),
            extensions: this.readExtensions(w[fb + 10]!, w[fb + 11]!),
          });
        }
        return {
          tag: 'object',
          val: {
            fields,
            extra: extraTyId === NONE_U32 ? undefined : extraTyId,
          },
        };
      }
      case 4: {
        const exclusive = (w[b + 1]! & 1) !== 0;
        const mStart = w[b + 2]!;
        const mLen = w[b + 3]!;
        const discId = w[b + 4]!;
        let discriminator: witHost.DiscriminatorInfo | undefined;
        if (discId !== NONE_U32) {
          const db = this.tableOff(8) + discId * DISCRIMINATOR_STRIDE;
          const casesStart = w[db + 4]!;
          const casesLen = w[db + 5]!;
          const defaultModel = w[db + 6]!;
          const kvBase = this.tableOff(10);
          const cases: [string, number][] = [];
          for (let i = 0; i < casesLen; i++) {
            const kb = kvBase + (casesStart + i) * KV_STRIDE;
            cases.push([this.readStr(w[kb]!, w[kb + 1]!), w[kb + 4]!]);
          }
          discriminator = {
            wireName: this.readStr(w[db]!, w[db + 1]!),
            name: this.readNameWords(w[db + 2]!, w[db + 3]!),
            cases,
            default: defaultModel === NONE_U32 ? undefined : defaultModel,
          };
        }
        return {
          tag: 'union',
          val: {
            exclusive,
            members: this.readU32Slice(mStart, mLen),
            discriminator,
          },
        };
      }
      case 5: {
        return {
          tag: 'intersection',
          val: this.readU32Slice(w[b + 1]!, w[b + 2]!),
        };
      }
      case 6: {
        // `arena.rs` encodes Model as `[6, 0, model_id, 0, 0, 0]`.
        return {
          tag: 'model',
          val: w[b + 2]!,
        };
      }
      default:
        return { tag: 'scalar', val: { tag: 'unknown' } };
    }
  }

  getLocation(_methodId: number, objectTypeId: number, fieldIndex: number): witHost.Location | undefined {
    const b = this.tableOff(3) + objectTypeId * TYPE_STRIDE;
    const w = this.words;
    if (w[b] !== 3) {
      return undefined;
    }
    const fieldsStart = w[b + 2]!;
    const fieldsLen = w[b + 3]!;
    if (fieldIndex >= fieldsLen) {
      return undefined;
    }
    const fb = this.tableOff(4) + (fieldsStart + fieldIndex) * FIELD_STRIDE;
    const locBits = (w[fb + 5]! >>> 4) & 0x07;
    if (locBits === 1) {
      return { tag: 'path' };
    }
    if (locBits === 2) {
      return { tag: 'query', val: false };
    }
    if (locBits === 3) {
      return { tag: 'query', val: true };
    }
    return undefined;
  }

  toHostForge(): witHost.Forge {
    const w = this.words;
    const groupCount = this.tableCount(0);
    const groupOrder = new Uint32Array(groupCount);
    for (let i = 0; i < groupCount; i++) {
      groupOrder[i] = i;
    }
    return {
      info: {
        version: this.readStr(w[3]!, w[4]!),
        description: this.readStr(w[5]!, w[6]!),
        baseUrl: this.readStr(w[7]!, w[8]!),
        extensions: this.readExtensions(w[48]!, w[49]!),
      },
      groupOrder,
      groups: lazyIndexedArray(groupCount, (id) => this.getGroup(id)),
      methods: lazyIndexedArray(this.tableCount(1), (id) => this.getMethod(id)),
      models: lazyIndexedArray(this.tableCount(2), (id) => this.getModel(id)),
      types: lazyIndexedArray(this.tableCount(3), (id) => this.getType(id)),
    };
  }
}

function lazyIndexedArray<T>(length: number, getAt: (index: number) => T): T[] {
  const cache: Array<T | undefined> = [];
  return new Proxy([] as T[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        return length;
      }
      if (typeof prop === 'string') {
        const idx = Number(prop);
        if (Number.isInteger(idx) && idx >= 0 && idx < length) {
          let item = cache[idx];
          if (item === undefined) {
            item = getAt(idx);
            cache[idx] = item;
          }
          return item;
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
let nextArenaSeq = 1n;

export function createArenaView(buffer: ArrayBufferLike, byteOffset: number, byteLen: number): ZeroCopyArenaView {
  return new ZeroCopyArenaView(buffer, byteOffset, byteLen, nextArenaSeq++);
}
