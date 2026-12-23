import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const fromRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * One build, two outputs:
 *  - dist/index.html   the standalone demo
 *  - dist/web-slm.js   the embeddable SDK + widget, with a stable file name
 *
 * `base: './'` keeps every URL relative, so dist/ can be served from any path.
 */
export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    // The ONNX Runtime and Transformers.js chunks are large and only load in the worker.
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: {
        demo: fromRoot('./index.html'),
        'web-slm': fromRoot('./src/index.ts'),
      },
      // Keep the public exports of web-slm.js, which nothing in the demo graph consumes.
      preserveEntrySignatures: 'exports-only',
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'web-slm' ? 'web-slm.js' : 'assets/[name]-[hash].js',
      },
    },
  },
});
