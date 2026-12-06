declare module 'virtual:jco-bindgen' {
  export const $init: Promise<void>;
  export interface GenerateOptions {
    name: string;
    instantiation?: { tag: 'async' } | { tag: 'sync' };
    noNodejsCompat?: boolean;
    noTypescript?: boolean;
    noNamespacedExports?: boolean;
  }
  export interface TranspiledResult {
    files: Array<[string, Uint8Array]>;
    imports: string[];
    exports: Array<[string, 'function' | 'instance']>;
  }
  export function generate(component: Uint8Array, options: GenerateOptions): TranspiledResult;
}
