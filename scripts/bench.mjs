/**
 * Fast benchmark of the built SDK: bundle sizes, instant-answer latency and a retrieval
 * scorecard. Needs `npm run build` first. It measures no model inference, which takes a
 * real browser.
 *
 * This is a report and never fails. `npm run eval` enforces budgets on the same numbers.
 */
import { loadSdk, measureBundle, measureLatency, printTable, runScorecard } from './scorecard.mjs';

const ITERATIONS = 500;

const count = (value) => value.toLocaleString('en-US');
const kilobytes = (bytes) => (bytes / 1024).toFixed(1);
const milliseconds = (value) => `${value.toFixed(3)} ms`;

async function printBundleSizes() {
  const files = await Promise.all(
    (await measureBundle()).map(async ({ name, raw, gzip }) => ({ name, raw, gzip: await gzip() })),
  );
  const total = {
    name: 'Total',
    raw: files.reduce((sum, file) => sum + file.raw, 0),
    gzip: files.reduce((sum, file) => sum + file.gzip, 0),
  };
  printTable(
    'Bundle sizes (dist/)',
    ['File', 'Raw B', 'Raw KB', 'Gzip B', 'Gzip KB'],
    [...files, total].map((file) => [
      file.name,
      count(file.raw),
      kilobytes(file.raw),
      count(file.gzip),
      kilobytes(file.gzip),
    ]),
  );
}

function printLatency(sdk) {
  const { first, p50, p95, p99 } = measureLatency(sdk, ITERATIONS);
  printTable(
    `Instant answers (answerFromKnowledge, ${ITERATIONS} runs in Node ${process.versions.node})`,
    ['Metric', 'Latency'],
    [
      ['First call (builds index)', milliseconds(first)],
      ['p50', milliseconds(p50)],
      ['p95', milliseconds(p95)],
      ['p99', milliseconds(p99)],
    ],
  );
}

function printScorecard(sdk) {
  const results = runScorecard(sdk);
  printTable(
    'Retrieval scorecard',
    ['Category', 'Correct', 'Share', 'Caveats right'],
    results.map(({ category, total, correct, caveats }) => [
      category,
      `${correct}/${total}`,
      `${Math.round((correct / total) * 100)}%`,
      caveats === null ? '-' : `${caveats}/${total}`,
    ]),
  );
  console.log('\nCorrect: the right entry ranks first, or nothing matches an out-of-scope question.');
  console.log('Caveats right: no "I don\'t have verified information about ...", except for "rates",');
  console.log('which the pack really does not cover.');
  const misses = results.flatMap((result) => result.misses);
  if (misses.length > 0) console.log(`\nMisses:\n  ${misses.join('\n  ')}`);
}

const sdk = await loadSdk();
await printBundleSizes();
printLatency(sdk);
printScorecard(sdk);
