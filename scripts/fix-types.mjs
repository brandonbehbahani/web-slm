/**
 * Adds `.js` to the relative imports in the declarations that `tsc` wrote. The sources leave it out,
 * and with `moduleResolution: nodenext` a consumer would silently get `any` for everything.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES = fileURLToPath(new URL('../dist-lib/types/', import.meta.url));

for (const name of await readdir(TYPES, { recursive: true })) {
  if (!name.endsWith('.d.ts')) continue;
  const path = join(TYPES, name);
  const code = await readFile(path, 'utf8');
  await writeFile(path, code.replace(/(\bfrom |\bimport\()(['"])(\.{1,2}\/[^'"]+?)(?:\.js)?\2/g, '$1$2$3.js$2'));
}
