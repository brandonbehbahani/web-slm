# Feature map

## Modules

| File | Responsibility | Depends on |
| --- | --- | --- |
| `src/index.ts` | Public exports. Built to `dist/web-slm.js`. | everything below |
| `src/types.ts` | Shared types, including the worker protocol. | – |
| `src/client.ts` | `createWebSLM`: state machine, worker lifecycle, choosing how to answer. | `fallback`, `grounding`, `knowledge`, `cache`, `models` |
| `src/worker.ts` | Owns the model: device choice, pausable download, generation, abort. | Transformers.js, `device`, `cache` |
| `src/fallback.ts` | `retrieveKnowledge` and `answerFromKnowledge`: scoring and instant answers. | `types` |
| `src/grounding.ts` | Finds links, addresses, handles and numbers that the facts do not contain. | – |
| `src/knowledge/portfolio.ts` | Brandon's knowledge pack and `buildSystemPrompt`. | `types` |
| `src/device.ts` | WebGPU, shader-f16 and WASM detection, and the order to try them. | `types` |
| `src/cache.ts` | Clears and inspects the model cache. | – |
| `src/models.ts` | Known models, download sizes, byte formatting. | `types` |
| `src/widget.ts` | `WebSLMWidget.mount`: the chat interface. | `client`, `markdown`, `models` |
| `src/widget.css` | Widget styles, inlined into the shadow root. | – |
| `src/markdown.ts` | Safe rendering of a small Markdown subset to DOM nodes. | – |
| `index.html`, `demo/` | Demo page with the live inspector. | `src/index`, `src/models` |
| `tests/` | Retrieval, pack integrity, grounding check, and client tests with a mock worker. | – |
| `tests/adversarial.test.ts` | Prompt injection, out-of-scope questions, extreme input, abort and grounding edge cases. Known gaps are pinned with `it.fails` and `it.todo`. | `client`, `fallback`, `grounding`, `knowledge` |
| `scripts/bench.mjs` | `npm run bench`: bundle sizes, instant-answer latency and a retrieval scorecard. Runs in Node, without a browser or model. | a built `dist/` |

## Data flow

### Loading the model

1. `client.preload()` creates the worker and sends `preload`. With `preloadOnIdle`, this happens when the page is idle, unless data saver is on.
2. The worker detects devices and tries them in order: WebGPU with `q4f16` (or `q4` without shader-f16), then WASM with `q4`.
3. `progress` events report the download. `pause` stops reading the response, so the transfer stalls; `resume` continues it.
4. `loading` follows once the weights are in. On WebGPU a one-token run then compiles the shaders and proves that the GPU works.
5. `ready` carries the device and dtype. A failed download gives `load-error` and does not try another device.

### Answering a question

1. `client.ask()` checks the state. If the model is not ready, `answerFromKnowledge` answers.
2. `retrieveKnowledge` picks the relevant entries. No match, or a best match marked `exact`, is also answered from the pack.
3. Otherwise `buildSystemPrompt` turns the entries into a prompt and the worker streams `token` events.
4. On `complete`, `findUnsupportedDetails` compares the text with the prompt. Unsupported details, errors and empty answers fall back to the pack, with `fallbackReason` set.
5. A new question or `abort()` settles the current answer immediately. The worker stops at its next token.

### Client states

```
idle ──► downloading ──► loading ──► ready ◄──► generating
  │        ▲     │          │
  │        │     ▼          ▼
  └──► paused ◄──┘        error ──► downloading (retry)

fallback-only: no worker can run here
```

`idle` goes to `paused` when a scheduled idle preload is cancelled. `error` can be reached from any state if the worker crashes.

## Retrieval scoring

Text is lowercased, accents and plurals are folded, and stop words and the subject's name are dropped. Each matching word adds its field weight (alias, title, tag, summary, details) times its rarity in the pack. An alias found as a phrase adds a large bonus. An entry needs an alias match or at least half of the question's weighted words, and at least 55% of the best score.

## Extension points

| To | Do this |
| --- | --- |
| Use other content | Pass your own `KnowledgePack` as `knowledge`. |
| Fix a question that finds the wrong entry | Add an alias to the right entry, and a case to `tests/fallback.test.ts`. |
| Close a known gap | Fix it, then change its `it.fails` in `tests/adversarial.test.ts` to `it`. |
| Extend the retrieval scorecard | Add a question and its expected entry to `SCORECARD` in `scripts/bench.mjs`. |
| Keep the model away from an entry | Set `exact: true` on it. |
| Add a model | Pass `modelId`, or add it to `SUPPORTED_MODELS` to list it in the demo. |
| Build your own interface | Use `createWebSLM` without the widget. |
| Host the worker elsewhere, or mock it | Pass `workerFactory`. |
| Extend the worker | Add to `WorkerRequest` and `WorkerEvent` in `src/types.ts`. The compiler finds the places to update. |
