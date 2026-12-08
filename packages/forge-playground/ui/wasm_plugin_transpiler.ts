// Lazy-loaded browser bundle for transpiling Forge WIT Component `.wasm` plugins into JS + core WASM modules.
// Only fetched when a user uploads or drops a `.wasm` plugin in the Playground.

import { $init, generate, type TranspiledResult } from 'virtual:jco-bindgen';

export type { TranspiledResult };

export async function transpileWasmComponent(wasmBytes: Uint8Array, name = 'plugin'): Promise<TranspiledResult> {
  await $init;
  return generate(wasmBytes, {
    name,
    instantiation: { tag: 'async' },
    noNodejsCompat: true,
    noTypescript: true,
    noNamespacedExports: false,
  });
}
