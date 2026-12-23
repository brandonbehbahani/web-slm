# Feature map

## Modules

| File | Responsibility | Depends on |
| --- | --- | --- |
| `src/index.ts` | Public exports. Built to `dist/web-slm.js`. | everything below |
| `src/types.ts` | Shared types, including the worker protocol. | – |
| `src/client.ts` | `createWebSLM`: state machine, choosing a tier and default model, worker lifecycle, asking for persistent storage, choosing how to answer. | `builtin`, `multitab`, `fallback`, `grounding`, `knowledge`, `cache`, `storage`, `device`, `models` |
| `src/builtin.ts` | Tier 0: Chrome's `LanguageModel` behind the worker protocol. Runs on the page. | `device`, `cache`, `metrics`, `prompt` |
| `src/multitab.ts` | Shares one worker between tabs: leader election, delegation and failover, also behind the worker protocol. | `types` |
| `src/worker.ts` | Owns the model: device choice, WASM threads, storage check, pausable download, generation, abort. | Transformers.js, `device`, `cache`, `storage`, `ort`, `models`, `kvcache`, `metrics`, `prompt`, `yield` |
| `src/kvcache.ts` | `createPrefixCache`: keeps the attention states of the last prompt and hands out copies of the shared prefix. | – |
| `src/prompt.ts` | `buildUserPrompt`: the question as every model sees it. | – |
| `src/metrics.ts` | `createTokenMeter`: prompt tokens, reused tokens, output tokens, first-token time and rate. | `types` |
| `src/yield.ts` | `yieldToMessages`: lets an `abort` through between WASM steps, without the 4 ms timer clamp. | – |
| `src/fallback.ts` | `retrieveKnowledge` and `answerFromKnowledge`: scoring and instant answers. `limitQuestion` caps the input at `MAX_QUESTION_LENGTH`. | `types` |
| `src/grounding.ts` | `createGroundingCheck`: finds links, addresses, handles, values and names that the facts do not contain, and the part of an unfinished text that is safe to show. | – |
| `src/knowledge/portfolio.ts` | Brandon's knowledge pack, `buildSystemPrompt`, and `formatFacts`, which the grounding check shares with the prompt. | `types` |
| `src/device.ts` | WebGPU, software GPU, shader-f16, WASM, isolation, thread count and built-in model detection, the device class (`getDeviceClass`), the order to try devices, and `checkMemory`. | `types` |
| `src/storage.ts` | Weights in OPFS: `fetchThroughStorage` stores a download while it streams and resumes it with HTTP Range. Also inspects and clears OPFS, and asks for persistence. | – |
| `src/cache.ts` | Everything stored, in OPFS and the Cache API: `modelCache` for Transformers.js, `inspectModelCache`, `clearModelCache`. `checkStorage` compares what is left to download with the free space. | `storage`, `models`, `types` |
| `src/models.ts` | Model catalog with tiers, licences, sizes and the dtype for WASM. `recommendModel`, `getDefaultModelId`. | `device`, `types` |
| `src/ort.ts` | URLs of the ONNX Runtime files that are built into `dist/assets/`. | – |
| `src/offline.ts` | `registerOffline`: registers the Service Worker and reports when the files are stored. | – |
| `src/widget.ts` | `WebSLMWidget.mount`: the chat interface. | `client`, `fallback`, `markdown`, `models` |
| `src/widget.css` | Widget styles, inlined into the shadow root. | – |
| `src/markdown.ts` | Safe rendering of a small Markdown subset to DOM nodes. | – |
| `index.html`, `demo/` | Demo page with the live inspector. | `src/index`, `src/models` |
| `demo/sw.ts` | Service Worker of the demo, built to `dist/sw.js`. `vite.config.ts` fills in the list of files and a version. | – |
| `tests/` | Retrieval, pack integrity, grounding check, device limits, model recommendations, storage and resuming against a local HTTP server, offline registration, token metrics, built-in model, tab sharing, KV cache, client tests with a mock worker, and `worker.test.ts`, which runs the real worker with a mock of Transformers.js. | – |
| `tests/adversarial.test.ts` | Prompt injection, out-of-scope questions, extreme input, abort and grounding edge cases. Known gaps are pinned with `it.fails` and `it.todo`. | `client`, `fallback`, `grounding`, `knowledge` |
| `scripts/bench.mjs` | `npm run bench`: bundle sizes, instant-answer latency and a retrieval scorecard. Runs in Node, without a browser or model. | a built `dist/` |

## Data flow

### Choosing a tier

`createWebSLM` asks `detectBuiltInAI` for the state of Chrome's model. If it is `available`, `createBuiltInAIWorker` takes the place of the worker and the client is `ready`. A `preload()` during that check waits for it. In every other case, and after a failure of the built-in model, `preload()` loads the worker as described below.

The built-in model, the tab coordinator and the real worker all implement `WorkerLike`, so prompt, preview, grounding check, metrics and abort are the same code for all of them.

### Sharing between tabs

1. `createTabSharedWorker` requests the Web Lock `web-slm/1:<modelId>`. The tab that gets it is the leader and creates the real worker. The others queue for the lock and follow.
2. Followers send `WorkerRequest`s over a `BroadcastChannel`. The leader prefixes their ids, forwards the requests and returns the events to the tab that asked. Loading events go to all tabs.
3. Every tab also holds a lock of its own. When the leader can take it, that tab is gone and its generation is aborted.
4. The browser releases the leader's lock when it closes. Followers also ping it every 3 s and steal the lock after three unanswered pings.
5. The new leader fails open questions, which the pack then answers, and repeats the last `preload`. A replaced leader that wakes up drops its worker and follows.

### Loading the model

1. `client.preload()` runs `checkMemory`, creates the worker and sends `preload`. With `preloadOnIdle`, this happens when the page is idle, unless data saver is on.
2. The worker detects devices and tries them in order: WebGPU with `q4f16` (or `q4` without shader-f16), then WASM with the `wasmDtype` of the model (`int8`, or `q4` for models that are not in the catalog). A software GPU counts as no WebGPU. Before each attempt `checkStorage` makes sure that the rest of the weights fits.
3. `progress` events report the download. `pause` stops reading the response, so the transfer stalls, and writes down the position; `resume` continues it. See [Storing the weights](#storing-the-weights).
4. `loading` follows once the weights are in. On WebGPU a one-token run then compiles the shaders and proves that the GPU works.
5. `ready` carries the device and dtype. A failed download gives `load-error` and does not try another device.
6. A refused load ends in `error` with `blocked` set to the reason. `preload({ ignoreLimits: true })` skips both checks.

### Storing the weights

Transformers.js asks `modelCache.match` first, then `env.fetch`, and then calls `modelCache.put`. Small files are in the Cache API. Weights go through `fetchThroughStorage`:

1. A complete file in OPFS is the response. Weights that an earlier version put in the Cache API are used as well.
2. Otherwise `<encoded URL>.part` is opened, which locks it. Every chunk is written before it is passed on. After every 4 MB, on pause and on errors, the position is saved in `<encoded URL>.meta.json`.
3. With a part, the request has `Range`, and `If-Range` if there is a strong ETag. A 206 is only used if its `Content-Range` and ETag fit, because the Hub's CDN ignores `If-Range`. Everything else starts over: 200, 416, a changed file. Server errors keep the part.
4. Once all bytes are there, the part is renamed and the metadata removed. `modelCache.put` then has nothing to do.

Without OPFS, with a full disk, or while another tab has the lock, the download goes on without it, and `modelCache.put` uses the Cache API.

### Offline

`dist/sw.js` stores the page, the scripts and the ONNX runtime when the demo is first opened. Files in `assets/` have a hash in their name and are served from the cache first, everything else from the network first. It ignores other origins, so model files stay with the worker. The SDK does not register it by itself.

### Answering a question

1. `client.ask()` checks the state. If the model is not ready, `answerFromKnowledge` answers.
2. `retrieveKnowledge` picks the relevant entries. No match, or a best match marked `exact`, is also answered from the pack.
3. Otherwise `buildSystemPrompt` turns the entries into a prompt and the worker streams `token` events. `onToken` only receives text that `verifiedPrefix` has cleared.
   The worker compares the token ids with those of the last prompt and passes copies of the states for the shared prefix to `generate` as `past_key_values`. If that fails before the first token, it runs once more without.
4. If no checked text arrives within 400 ms, `onPreview` receives the pack's answer. The widget shows it until the final answer is there.
5. On `complete`, `findUnsupported` compares the text with the facts, without the question or the instructions. The answer carries the worker's token `metrics`. Unsupported details, errors and empty answers fall back to the pack, with `fallbackReason` set.
6. A new question or `abort()` settles the current answer immediately, with the checked text only. The worker stops at its next token.

### Client states

```
idle ──► downloading ──► loading ──► ready ◄──► generating
  │        ▲     │          │
  │        │     ▼          ▼
  └──► paused ◄──┘        error ──► downloading (retry)

fallback-only: no worker can run here
```

`idle` goes straight to `ready` when the built-in model is available, and `ready` returns to `idle` when it fails. `ready` goes to `loading` when another tab ran the model and is gone.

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
| Add a model | Pass `modelId`, or add it to `SUPPORTED_MODELS` to list it in the demo. Take the sizes from the Hub: `int8` (`model_int8.onnx`) and `q8` (`model_quantized.onnx`) are different files. |
| Build your own interface | Use `createWebSLM` without the widget. |
| Host the worker elsewhere, or mock it | Pass `workerFactory`. |
| Extend the worker | Add to `WorkerRequest` and `WorkerEvent` in `src/types.ts`. The compiler finds the places to update. |
