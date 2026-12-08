// Minimal pure-browser WASI Preview 2 shim (zero Node.js dependencies).
//
// Serves two purposes in the Forge Web Playground:
// 1. Satisfies `@bytecodealliance/preview2-shim/*` imports used by `jco-transpile`'s
//    `js-component-bindgen-component.js` when transpiling uploaded `.wasm` components in-browser.
// 2. Provides `createPluginWasiImports()` for instantiating arbitrary user-uploaded Forge WIT
//    Component `.wasm` plugins (compiled from JS/TS, Rust, Go, Python, etc.) via a Proxy that
//    resolves both unversioned (`wasi:io/streams`) and versioned (`wasi:io/streams@0.2.x`) specs.

const utf8Decoder = new TextDecoder();
const MAX_CAPTURE_BYTES = 64 * 1024;

export class WasiError extends Error {
  private readonly detail: string;
  constructor(message = 'WASI error') {
    super(message);
    this.detail = message;
  }
  toDebugString(): string {
    return this.detail;
  }
}

export class Pollable {
  ready(): boolean {
    return true;
  }
  block(): void {
    // No-op in synchronous browser sandbox.
  }
}

export class InputStream {
  private readonly data: Uint8Array;
  private offset = 0;

  constructor(data: Uint8Array = new Uint8Array(0)) {
    this.data = data;
  }

  read(len: bigint): Uint8Array {
    if (this.offset >= this.data.byteLength) {
      throw { tag: 'closed' };
    }
    const maxLen = Number(
      len > BigInt(this.data.byteLength - this.offset) ? BigInt(this.data.byteLength - this.offset) : len,
    );
    const slice = this.data.subarray(this.offset, this.offset + maxLen);
    this.offset += slice.byteLength;
    return slice;
  }

  blockingRead(len: bigint): Uint8Array {
    return this.read(len);
  }

  skip(len: bigint): bigint {
    if (this.offset >= this.data.byteLength) {
      throw { tag: 'closed' };
    }
    const remaining = BigInt(this.data.byteLength - this.offset);
    const skipped = len > remaining ? remaining : len;
    this.offset += Number(skipped);
    return skipped;
  }

  blockingSkip(len: bigint): bigint {
    return this.skip(len);
  }

  subscribe(): Pollable {
    return new Pollable();
  }
}

export class OutputStream {
  private readonly chunks?: string[] | undefined;
  private capturedBytes = 0;

  constructor(chunks?: string[]) {
    this.chunks = chunks;
  }

  checkWrite(): bigint {
    return 1024n * 1024n;
  }

  write(contents: Uint8Array): void {
    if (!this.chunks || contents.byteLength === 0 || this.capturedBytes >= MAX_CAPTURE_BYTES) {
      return;
    }
    const allowed = Math.min(contents.byteLength, MAX_CAPTURE_BYTES - this.capturedBytes);
    this.capturedBytes += allowed;
    this.chunks.push(utf8Decoder.decode(contents.subarray(0, allowed), { stream: true }));
  }

  blockingWriteAndFlush(contents: Uint8Array): void {
    this.write(contents);
    this.flush();
  }

  flush(): void {
    // Immediate in-memory sink.
  }

  blockingFlush(): void {
    // Immediate in-memory sink.
  }

  writeZeroes(len: bigint): void {
    if (len > 0n && this.chunks && this.capturedBytes < MAX_CAPTURE_BYTES) {
      const count = Number(len > 1024n ? 1024n : len);
      this.write(new Uint8Array(count));
    }
  }

  blockingWriteZeroesAndFlush(len: bigint): void {
    this.writeZeroes(len);
  }

  splice(src: InputStream, len: bigint): bigint {
    const bytes = src.read(len);
    this.write(bytes);
    return BigInt(bytes.byteLength);
  }

  blockingSplice(src: InputStream, len: bigint): bigint {
    return this.splice(src, len);
  }

  subscribe(): Pollable {
    return new Pollable();
  }
}

export class TerminalInput {}
export class TerminalOutput {}
export class Descriptor {}
export class DirectoryEntryStream {}

function getRandomBytes(len: bigint): Uint8Array {
  const n = Math.max(0, Math.min(Number(len), 16 * 1024 * 1024));
  const out = new Uint8Array(n);
  // Web Crypto getRandomValues caps at 65,536 bytes per call.
  for (let offset = 0; offset < n; offset += 65536) {
    const chunk = out.subarray(offset, Math.min(offset + 65536, n));
    crypto.getRandomValues(chunk);
  }
  return out;
}

function getRandomU64(): bigint {
  const buf = new BigUint64Array(1);
  crypto.getRandomValues(buf);
  return buf[0]!;
}

// ---------------------------------------------------------------------------
// Exports matching `@bytecodealliance/preview2-shim/{cli,filesystem,io,random}`
// (used when bundling `jco-transpile`'s `js-component-bindgen-component.js`).
// ---------------------------------------------------------------------------

export const environment = {
  getEnvironment(): [string, string][] {
    return [];
  },
  getArguments(): string[] {
    return [];
  },
  initialCwd(): string | undefined {
    return undefined;
  },
};

export const exit = {
  exit(status: { tag: 'ok' } | { tag: 'err' }): void {
    if (status && status.tag === 'err') {
      throw new Error('WASI component exited with error status');
    }
  },
  exitWithCode(code: number): void {
    if (code !== 0) {
      throw new Error(`WASI component exited with status code ${code}`);
    }
  },
};

const defaultStdin = new InputStream();
const defaultStdout = new OutputStream();
const defaultStderr = new OutputStream();

export const stdin = {
  getStdin(): InputStream {
    return defaultStdin;
  },
};

export const stdout = {
  getStdout(): OutputStream {
    return defaultStdout;
  },
};

export const stderr = {
  getStderr(): OutputStream {
    return defaultStderr;
  },
};

export const terminalInput = { TerminalInput };
export const terminalOutput = { TerminalOutput };
export const terminalStdin = {
  getTerminalStdin(): TerminalInput | undefined {
    return undefined;
  },
};
export const terminalStdout = {
  getTerminalStdout(): TerminalOutput | undefined {
    return undefined;
  },
};
export const terminalStderr = {
  getTerminalStderr(): TerminalOutput | undefined {
    return undefined;
  },
};

export const preopens = {
  getDirectories(): [Descriptor, string][] {
    return [];
  },
};

export const types = {
  Descriptor,
  DirectoryEntryStream,
  filesystemErrorCode(): undefined {
    return undefined;
  },
};

export const error = {
  Error: WasiError,
};

export const streams = {
  InputStream,
  OutputStream,
};

export const random = {
  getRandomBytes,
  getRandomU64,
};

// ---------------------------------------------------------------------------
// Dynamic WASI Preview 2 import object for user-uploaded Forge `.wasm` plugins.
// Resolves both unversioned (`wasi:io/streams`) and versioned (`wasi:io/streams@0.2.x`)
// interface specifiers seamlessly.
// ---------------------------------------------------------------------------

export function createPluginWasiImports(stderrChunks?: string[], stdoutChunks?: string[]): Record<string, unknown> {
  const pluginStdin = new InputStream();
  const pluginStdout = new OutputStream(stdoutChunks);
  const pluginStderr = new OutputStream(stderrChunks);

  const pollInterface = {
    Pollable,
    poll(list: Pollable[]): Uint32Array {
      const ready: number[] = [];
      for (let i = 0; i < list.length; i++) {
        ready.push(i);
      }
      return new Uint32Array(ready);
    },
  };

  const wallClock = {
    now(): { seconds: bigint; nanoseconds: number } {
      const ms = Date.now();
      const seconds = BigInt(Math.floor(ms / 1000));
      const nanoseconds = Math.floor((ms % 1000) * 1_000_000);
      return { seconds, nanoseconds };
    },
    resolution(): { seconds: bigint; nanoseconds: number } {
      return { seconds: 0n, nanoseconds: 1_000_000 };
    },
  };

  const monotonicClock = {
    now(): bigint {
      return BigInt(Math.round(performance.now() * 1_000_000));
    },
    resolution(): bigint {
      return 1_000n;
    },
    subscribeInstant(): Pollable {
      return new Pollable();
    },
    subscribeDuration(): Pollable {
      return new Pollable();
    },
  };

  const insecureRandom = {
    getInsecureRandomBytes: getRandomBytes,
    getInsecureRandomU64: getRandomU64,
  };

  const insecureSeed = {
    insecureSeed(): [bigint, bigint] {
      return [getRandomU64(), getRandomU64()];
    },
  };

  const baseInterfaces: Record<string, unknown> = {
    'wasi:cli/environment': environment,
    'wasi:cli/exit': exit,
    'wasi:cli/stdin': { getStdin: () => pluginStdin },
    'wasi:cli/stdout': { getStdout: () => pluginStdout },
    'wasi:cli/stderr': { getStderr: () => pluginStderr },
    'wasi:cli/terminal-input': terminalInput,
    'wasi:cli/terminal-output': terminalOutput,
    'wasi:cli/terminal-stdin': terminalStdin,
    'wasi:cli/terminal-stdout': terminalStdout,
    'wasi:cli/terminal-stderr': terminalStderr,
    'wasi:io/error': error,
    'wasi:io/poll': pollInterface,
    'wasi:io/streams': streams,
    'wasi:clocks/wall-clock': wallClock,
    'wasi:clocks/monotonic-clock': monotonicClock,
    'wasi:random/random': random,
    'wasi:random/insecure': insecureRandom,
    'wasi:random/insecure-seed': insecureSeed,
    'wasi:filesystem/types': types,
    'wasi:filesystem/preopens': preopens,
  };

  return new Proxy(baseInterfaces, {
    get(target, prop: string | symbol): unknown {
      if (typeof prop !== 'string') {
        return undefined;
      }
      if (prop in target) {
        return target[prop];
      }
      const atIdx = prop.indexOf('@');
      if (atIdx !== -1) {
        const unversioned = prop.slice(0, atIdx);
        if (unversioned in target) {
          return target[unversioned];
        }
      }
      return undefined;
    },
    has(target, prop: string | symbol): boolean {
      if (typeof prop !== 'string') {
        return false;
      }
      if (prop in target) {
        return true;
      }
      const atIdx = prop.indexOf('@');
      return atIdx !== -1 && prop.slice(0, atIdx) in target;
    },
  });
}
