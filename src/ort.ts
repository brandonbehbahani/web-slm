import asyncifyMjs from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import asyncifyWasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import plainMjs from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import plainWasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';

/**
 * Copies of the ONNX Runtime files that are built along with the worker. They come from the
 * `onnxruntime-web` that Transformers.js depends on, so the versions always match.
 */
export interface RuntimePaths {
  mjs: string;
  wasm: string;
}

/**
 * Replaces the jsDelivr URLs that Transformers.js sets with the local copy of the same variant.
 * It picks the one without asyncify for Safari before 26, and asyncify for everything else.
 */
export function getRuntimePaths(defaults: unknown): RuntimePaths {
  const wasm = (defaults as Partial<RuntimePaths> | undefined)?.wasm;
  const isPlain = typeof wasm === 'string' && wasm.endsWith('/ort-wasm-simd-threaded.wasm');
  return isPlain
    ? { mjs: plainMjs, wasm: plainWasm }
    : { mjs: asyncifyMjs, wasm: asyncifyWasm };
}
