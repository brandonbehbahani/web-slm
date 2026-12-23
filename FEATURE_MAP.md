# Feature map

## Modules

| File | Responsibility | Depends on |
| --- | --- | --- |
| `src/index.ts` | Public exports. Built to `dist/web-slm.js` and `dist-lib/web-slm.js`. The functions for stored files load `cache` on the first call. | everything below |
| `src/types.ts` | Shared types, including the worker protocol. | – |
| `src/client.ts` | `createWebSLM`: state machine, choosing a tier and default model, worker lifecycle, asking for persistent storage, choosing how to answer, conversation history. Loads `builtin`, `hybrid`, `multitab` and `cache` on demand. | `deferred`, `persistence`, `fallback`, `memory`, `retrieval`, `grounding`, `knowledge`, `device`, `models` |
| `src/builtin.ts` | Tier 0: Chrome's `LanguageModel` behind the worker protocol. Runs on the page. | `device`, `cache`, `metrics`, `prompt` |
| `src/multitab.ts` | Shares one worker between tabs: leader election, delegation and failover, also behind the worker protocol. A chunk of its own, loaded with the model. | `deferred`, `types` |
| `src/deferred.ts` | `createDeferredWorker` stands in for the shared worker while `multitab` is loading. `canShareAcrossTabs`. | `types` |
| `src/persistence.ts` | `requestPersistence`: asks the browser to keep the model. | – |
| `src/worker.ts` | Owns the model: device choice, WASM threads, storage check, pausable download, generation, abort. A second instance computes embeddings. | Transformers.js, `device`, `cache`, `storage`, `ort`, `models`, `kvcache`, `metrics`, `prompt`, `yield` |
| `src/kvcache.ts` | `createPrefixCache`: keeps the attention states of the last prompt and hands out copies of the shared prefix. | – |
| `src/prompt.ts` | `buildInstructions` and `buildUserPrompt`: the fixed rules and the fenced question, as every model sees them. `stripControlTokens` removes chat-template tokens. | – |
| `src/metrics.ts` | `createTokenMeter`: prompt tokens, reused tokens, output tokens, first-token time and rate. | `types` |
| `src/yield.ts` | `yieldToMessages`: lets an `abort` through between WASM steps, without the 4 ms timer clamp. | – |
| `src/retrieval.ts` | Reads a question (typos, synonyms, employers) and ranks entries with BM25. Also finds names and lists in a pack. `limitQuestion` caps the input at `MAX_QUESTION_LENGTH`. | `prompt`, `types` |
| `src/memory.ts` | `createConversationMemory`: remembers turns and resolves "it" and "the second one". | `retrieval`, `types` |
| `src/fallback.ts` | `retrieveKnowledge` and `answerFromKnowledge`: instant answers. `searchKnowledge` and `answerSearch` are the two halves the client uses. | `retrieval`, `memory`, `types` |
| `src/embeddings.ts` | List of embedding models and `reciprocalRankFusion`. | – |
| `src/hybrid.ts` | Optional search by meaning, and the embedder that runs in a worker. A chunk of its own, only loaded with `embeddings` set. | `embeddings`, `retrieval`, `types` |
| `src/grounding.ts` | `createGroundingCheck`: finds links, addresses, handles, values and names that the facts do not contain, and the part of an unfinished text that is safe to show. Also recognises repeated instructions, delimiters and a changed role. | `prompt` |
| `src/knowledge/portfolio.ts` | Brandon's knowledge pack, `buildSystemPrompt`, and `formatFacts`, which the grounding check shares with the prompt. | `prompt`, `types` |
| `src/device.ts` | WebGPU, software GPU, shader-f16, WASM, isolation, thread count and built-in model detection, the device class (`getDeviceClass`), the order to try devices, and `checkMemory`. | `types` |
| `src/storage.ts` | Weights in OPFS: `fetchThroughStorage` stores a download while it streams and resumes it with HTTP Range. Also inspects and clears OPFS. | `persistence` |
| `src/cache.ts` | Everything stored, in OPFS and the Cache API: `modelCache` for Transformers.js, `inspectModelCache`, `clearModelCache`. `checkStorage` compares what is left to download with the free space. | `storage`, `models`, `types` |
| `src/models.ts` | Model catalog with tiers, licences, sizes and the dtype for WASM. `recommendModel`, `getDefaultModelId`. | `device`, `types` |
| `src/ort.ts` | URLs of the ONNX Runtime files that are built into `dist/assets/`. | – |
| `src/offline.ts` | `registerOffline`: registers the Service Worker and reports when the files are stored. | – |
| `src/widget.ts` | `WebSLMWidget.mount`: the chat interface. | `client`, `fallback`, `markdown`, `models`, `theme` |
| `src/theme.ts` | `resolveTheme`: turns the `theme` option into a color scheme and `--web-slm-*` properties. No DOM. | `types` |
| `src/widget.css` | Widget styles, inlined into the shadow root. Defaults for both color schemes. | – |
| `src/markdown.ts` | Safe rendering of a small Markdown subset to DOM nodes. | – |
| `index.html`, `demo/` | Demo page with the theme switcher and the live inspector. | `src/index`, `src/models` |
| `demo/sw.ts` | Service Worker of the demo, built to `dist/sw.js`. `vite.config.ts` fills in the list of files and a version. | – |
| `vite.config.ts` | Builds `dist/`: the demo, its Service Worker and the embeddable SDK. | – |
| `vite.lib.config.ts`, `tsconfig.build.json`, `scripts/fix-types.mjs` | `npm run build:lib`: `dist-lib/`, the npm package. | – |
| `tests/` | Theme tokens, retrieval, conversation memory, prompt fence and leaks, search by meaning, pack integrity, grounding check, device limits, model recommendations, storage and resuming against a local HTTP server, offline registration, token metrics, built-in model, tab sharing, KV cache, client tests with a mock worker, and `worker.test.ts`, which runs the real worker with a mock of Transformers.js. | – |
| `tests/adversarial.test.ts` | Prompt injection, out-of-scope questions, extreme input, abort, follow-ups and grounding edge cases. The place to pin known gaps with `it.fails` and `it.todo`. | `client`, `fallback`, `memory`, `prompt`, `grounding`, `knowledge` |
| `scripts/scorecard.mjs` | The retrieval scorecard, and how latency and bundle sizes are measured. Runs in Node, without a browser or model. | a built `dist/` |
| `scripts/bench.mjs` | `npm run bench`: prints those measurements. | `scorecard.mjs` |
| `scripts/eval.mjs` | `npm run eval`: compares them with budgets, checks the prompt fence, and exits with 1 if one is missed. | `scorecard.mjs` |

## Data flow

### Choosing a tier

`createWebSLM` asks `detectBuiltInAI` for the state of Chrome's model. If it is `available`, `src/builtin.ts` is loaded and `createBuiltInAIWorker` takes the place of the worker and the client is `ready`. A `preload()` during that check waits for it. In every other case, and after a failure of the built-in model, `preload()` loads the worker as described below.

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

### Theming the widget

1. `resolveTheme` picks `dark` or `light`. For `auto`, the widget listens to `prefers-color-scheme` and resolves again on a change.
2. The scheme becomes `data-scheme` on the host element, and token overrides become inline `--web-slm-*` properties there. `setTheme` removes the ones it set before.
3. In the shadow root, each internal token reads its public property and falls back to the default of the scheme: `--accent: var(--web-slm-accent, …)`. `all: initial` on the host does not reset custom properties, so values from the page's CSS arrive as well. Inline ones win over them.

### Building the npm package

`vite.lib.config.ts` is an ordinary build with `src/index.ts` as the only entry, because Vite's library mode would inline the 27 MB runtime as base64. A small plugin rewrites the worker and runtime URLs to `new URL("./file", import.meta.url)`, the only form that Vite and webpack follow in a consumer's build. It fails the build if the worker URL no longer has that form. Transformers.js is part of the worker file, and therefore a `devDependency`. `tsc` writes the declarations, and `fix-types.mjs` adds the `.js` extensions that `moduleResolution: nodenext` needs.

### Answering a question

1. `searchKnowledge` asks the conversation memory to resolve references, reads the question and ranks the entries. With `embeddings`, `refine` merges a ranking by meaning into it, unless that takes longer than 150 ms.
2. The question and its entries are added to the memory, before the answer exists, because the next question may not wait for it.
3. The pack answers with `answerSearch` if the model is not ready, nothing matches, the best match is `exact`, it was found by meaning alone, or a follow-up asks mostly about things the pack has no words for.
4. Otherwise the entries with at least 75% of the best score, up to `topK`, go into `buildSystemPrompt`, and the worker streams `token` events. `buildUserPrompt` fences the resolved question and, for a follow-up, the one before it. `onToken` only receives text that `verifiedPrefix` has cleared.
   The worker compares the token ids with those of the last prompt and passes copies of the states for the shared prefix to `generate` as `past_key_values`. If that fails before the first token, it runs once more without.
5. If no checked text arrives within 400 ms, `onPreview` receives the pack's answer. The widget shows it until the final answer is there.
6. On `complete`, `leaksPrompt` looks for repeated instructions and a changed role, and `findUnsupported` compares the text with the facts, without the question or the instructions. The answer carries the worker's token `metrics`. Leaks, unsupported details, errors and empty answers fall back to the pack, with `fallbackReason` set.
7. A new question or `abort()` settles the current answer immediately, with the checked text only. The worker stops at its next token.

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

Text is lowercased, and accents and plurals are folded. Then every word of the question is read:

1. Stop words, fillers ("see", "please") and the subject's name are dropped.
2. A phrase in `SYNONYMS` is replaced if the pack has a better way of saying it.
3. A word the pack does not know is corrected to a topic word (alias, title or tag) within 1 edit from 4 letters, or 2 from 6. Real words, other endings and codes are left alone. Anything else is unknown and is named in the answer.
4. After "work at", "employed by" and similar, a name that no experience entry has becomes unknown.
5. Words about money only count if they are a topic of the pack, or next to another match.

An entry scores BM25 over its fields (alias, title, tag, summary, details, in falling weight), plus a bonus for the best alias found as a phrase. It needs an alias match or at least half of the question's words, weighted by rarity, and at least 55% of the best score. The entry a reference stands for always comes first.

## Extension points

| To | Do this |
| --- | --- |
| Use other content | Pass your own `KnowledgePack` as `knowledge`. |
| Fix a question that finds the wrong entry | Add an alias to the right entry, and a case to `tests/fallback.test.ts`. |
| Close a known gap | Fix it, then change its `it.fails` in `tests/adversarial.test.ts` to `it`. |
| Extend the retrieval scorecard | Add a question and its expected entry to `SCORECARD` in `scripts/scorecard.mjs`. |
| Add a theme token | Add it to `WebSLMTheme` in `src/types.ts` and read `--web-slm-<name>` in `src/widget.css`. `tests/theme.test.ts` compares the two. |
| Change a budget | Edit the constants at the top of `scripts/eval.mjs`. |
| Make lists work with "the second one" | Start each bullet of the overview with the name of its entry, followed by ` — ` or `:`. Both entries need the same `category`. |
| Search with your own embeddings | Pass `embeddings: { embed }`. |
| Keep the model away from an entry | Set `exact: true` on it. |
| Add a model | Pass `modelId`, or add it to `SUPPORTED_MODELS` to list it in the demo. Take the sizes from the Hub: `int8` (`model_int8.onnx`) and `q8` (`model_quantized.onnx`) are different files. |
| Build your own interface | Use `createWebSLM` without the widget. |
| Host the worker elsewhere, or mock it | Pass `workerFactory`. |
| Extend the worker | Add to `WorkerRequest` and `WorkerEvent` in `src/types.ts`. The compiler finds the places to update. |
