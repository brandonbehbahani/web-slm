import { copyFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const OUT_DIR = 'dist-lib';
const fromRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * Bundlers only follow `new URL('./file', import.meta.url)` when it is written exactly like that.
 * Vite wraps it in a second `new URL`, which works in browsers, but would leave the worker behind
 * when somebody bundles the package. All other URLs must not have this form: the ONNX Runtime
 * mentions a file that is not here and only matters when it is opened from disk, and webpack would
 * replace that with a module that throws.
 */
const bundlerFriendlyUrls = (): Plugin => ({
  name: 'web-slm:bundler-friendly-urls',
  generateBundle: {
    order: 'post',
    handler(_options, bundle) {
      const emitted = new Set(Object.keys(bundle).map((name) => basename(name)));
      const rewrite = (code: string): string =>
        code
          .replace(
            /new URL\(new URL\((`[^`$]+`),import\.meta\.url\)\.href,``\+import\.meta\.url\)/g,
            'new URL($1,import.meta.url)',
          )
          .replace(/(new \w+\()([^(),]+),import\.meta\.url\)/g, (_match, call: string, path: string) =>
            emitted.has(path.slice(1, -1))
              ? `${call}"./${path.slice(1, -1)}",import.meta.url)`
              : `${call}${path},""+import.meta.url)`,
          );
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk') file.code = rewrite(file.code);
        // Workers are built separately and arrive as assets.
        else if (file.fileName.endsWith('.js')) file.source = rewrite(String(file.source));
      }
      if (!Object.values(bundle).some((file) => file.type === 'chunk' && /new Worker\(new URL\("\.\/worker-/.test(file.code))) {
        this.error('The worker URL has an unexpected shape, so bundlers would not find the worker.');
      }
    },
  },
});

/** The worker contains Transformers.js, whose license has to travel with it. */
const bundledLicense = (): Plugin => ({
  name: 'web-slm:bundled-license',
  async closeBundle() {
    await copyFile(
      fromRoot('./node_modules/@huggingface/transformers/LICENSE'),
      fromRoot(`./${OUT_DIR}/LICENSE.transformers.js`),
    );
  },
});

/**
 * The npm package: `dist-lib/web-slm.js` with its chunks, worker and ONNX Runtime files. Not Vite's
 * library mode, which would inline the 27 MB runtime as base64. `npm run build:lib` adds the types.
 */
export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [bundlerFriendlyUrls(), bundledLicense()],
  worker: { format: 'es' },
  build: {
    outDir: OUT_DIR,
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
    modulePreload: false,
    rollupOptions: {
      input: { 'web-slm': fromRoot('./src/index.ts') },
      preserveEntrySignatures: 'exports-only',
      output: { entryFileNames: '[name].js' },
    },
  },
});
