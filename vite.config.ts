import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const fromRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * Tells the Service Worker which files to store. The version covers their content: hashed names
 * change with it, and the others are hashed here.
 */
const offlineFiles = (): Plugin => ({
  name: 'web-slm:offline-files',
  apply: 'build',
  generateBundle: {
    order: 'post',
    handler(_options, bundle) {
      const worker = bundle['sw.js'];
      if (worker?.type !== 'chunk') return;
      const files: string[] = [];
      const version = createHash('sha256');
      for (const [name, file] of Object.entries(bundle).sort(([a], [b]) => (a < b ? -1 : 1))) {
        // Only Safari before 26 loads the runtime without asyncify. It is stored on first use, so
        // that nobody else has to download it.
        if (name === 'sw.js' || /ort-wasm-simd-threaded-/.test(name)) continue;
        files.push(name === 'index.html' ? './' : name);
        version.update(name).update(file.type === 'chunk' ? file.code : file.source);
      }
      worker.code = worker.code
        .replaceAll('__OFFLINE_FILES__', () => JSON.stringify(files))
        .replaceAll('__OFFLINE_VERSION__', () => JSON.stringify(version.digest('hex').slice(0, 12)));
    },
  },
});

/**
 * One build, three outputs:
 *  - dist/index.html   the standalone demo
 *  - dist/sw.js        the Service Worker that makes the demo work offline
 *  - dist/web-slm.js   the embeddable SDK + widget, with a stable file name
 *
 * `base: './'` keeps every URL relative, so dist/ can be served from any path.
 */
export default defineConfig({
  base: './',
  plugins: [offlineFiles()],
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    // The ONNX Runtime and Transformers.js chunks are large and only load in the worker.
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: {
        demo: fromRoot('./index.html'),
        'web-slm': fromRoot('./src/index.ts'),
        sw: fromRoot('./demo/sw.ts'),
      },
      // Keep the public exports of web-slm.js, which nothing in the demo graph consumes.
      preserveEntrySignatures: 'exports-only',
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'web-slm' || chunk.name === 'sw' ? `${chunk.name}.js` : 'assets/[name]-[hash].js',
      },
    },
  },
});
