# web-slm

A small language model (SLM) that runs in your visitor's browser, with a chat widget to talk to it. There is no backend.

- **Instant answers.** A local knowledge pack answers right away, before any model is downloaded.
- **Local model.** A quantized instruct model can take over in a Web Worker, on WebGPU with automatic WASM fallback. Tabs share one copy.
- **No download where possible.** If Chrome's built-in model is ready, it is used instead.
- **Grounded.** The model only sees facts from the knowledge pack, and answers with details that are not in those facts are replaced.
- **Conversational.** Follow-ups such as "What is it built with?" and "Tell me about the second one" work, with and without a model.
- **Isolated.** The widget lives in a Shadow DOM, so page and widget styles do not affect each other.

## How it works

```
 Page (main thread)                                  Dedicated Web Worker
┌────────────────────────────────────────────┐      ┌───────────────────────────┐
│ WebSLMWidget (Shadow DOM)                  │      │ worker.ts                 │
│        │ ask()                             │      │  Transformers.js v4       │
│        ▼                                   │      │  WebGPU (q4f16 or q4)     │
│ WebSLMClient ──► retrieveKnowledge(pack)   │      │   └─ falls back to        │
│        │                                   │      │  WASM (int8)              │
│        ├─ model not ready,                 │      │                           │
│        │  no match, or exact entry         │      │                           │
│        │    └─► answerFromKnowledge()      │      │                           │
│        │         "Instant Knowledge"       │      │                           │
│        │                                   │      │                           │
│        └─ model ready ── facts + question ─┼─────►│  generate                 │
│             "Local SLM"  ◄── tokens ───────┼──────│                           │
│             └─ details checked vs. facts   │      │                           │
└────────────────────────────────────────────┘      └─────────────┬─────────────┘
                                                                  │ model files
                                                    Hugging Face Hub ─► OPFS
```

The client prefers the first tier that is ready:

| Tier | Runs | `tier` / `device` |
| --- | --- | --- |
| 0. Chrome Built-in AI | In the browser, through `LanguageModel` on the page | `browser-native` / `browser-native` |
| 1. Downloaded model | In the worker, on WebGPU or WASM | `local-model` / `webgpu`, `wasm` |
| 2. Instant Knowledge | On the page | `instant-knowledge` / `fallback` |

All tiers get the same facts, and all model answers go through the same check.

## Quickstart

Requires Node 22.12 or newer.

```bash
npm install
npm run dev
```

Open the printed URL. Nothing is downloaded until you press **Load Local SLM**.

## Embed the widget

1. Run `npm run build`.
2. Copy `dist/` to `/web-slm/` on your site.
3. Add this before `</body>`:

```html
<script type="module">
  import { WebSLMWidget } from '/web-slm/web-slm.js';

  WebSLMWidget.mount({ preloadOnIdle: true });
</script>
```

The files must be on the same origin as the page, because browsers refuse to start workers from another origin. If the worker cannot start, the widget keeps giving instant answers.

`preloadOnIdle: true` downloads hundreds of megabytes without asking, except for visitors with data saver on. Safari and Firefox do not report data saver. Leave it off to let visitors opt in with the widget's **Load** button.

### From npm

The package is ready but **not published yet**. Until then, run `npm pack` here and install the `.tgz` file it creates.

```bash
npm install web-slm
```

```ts
import { WebSLMWidget } from 'web-slm';

WebSLMWidget.mount({ theme: 'auto' });
```

The package contains ES modules, type declarations, the worker and the ONNX Runtime files, and installs no dependencies. It is about 11 MB to download and 42 MB on disk, nearly all of it the runtime. Call `mount` in the browser only; importing the package on a server is safe.

Vite 8 (`vite dev` and `vite build`) and webpack 5 were tested and need no configuration: they pick up the worker and the runtime files by themselves.

### On brandonbehbahani.github.io

The portfolio is a Next.js static export. Either:

- copy `dist/` to `public/web-slm/` in the portfolio repository, or
- publish this repository [with GitHub Pages](#deploy-to-github-pages). It is then served from `https://brandonbehbahani.github.io/web-slm/`, which is the same origin.

Then add this to the page:

```html
<script type="module">
  import { WebSLMWidget } from '/web-slm/web-slm.js';

  WebSLMWidget.mount({ preloadOnIdle: false });
</script>
```

The portfolio uses `preloadOnIdle: false`: Instant Knowledge answers at once with no model download, and visitors press **Load** if they want the local model. Set it to `true` to change that.

## Deploy to GitHub Pages

All URLs in `dist/` are relative, so it works at `/` and at `/web-slm/`. Check it locally with `npm run build && npm run preview:pages`, which serves it at `http://localhost:4173/web-slm/`.

### From the command line

Run this in a clean checkout. It builds the demo and replaces the `gh-pages` branch with it:

```bash
npm ci && npm run build && touch dist/.nojekyll && npx gh-pages@6 --dist dist --dotfiles --message "Deploy demo"
```

Once, after the first run: **Settings → Pages → Build and deployment → Source: Deploy from a branch**, branch `gh-pages`, folder `/ (root)`. The site appears at `https://brandonbehbahani.github.io/web-slm/`. Run the command again for every update.

### With GitHub Actions

Alternatively, let every push to `main` deploy. Set **Settings → Pages → Source** to **GitHub Actions**, and add this file as `.github/workflows/pages.yml` after the merge. Pushing it needs a token with the `workflow` scope; creating the file on github.com works too.

```yaml
name: Deploy demo to GitHub Pages

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm run typecheck
      - run: npm test
      - run: npm run build
      - run: npm run eval
      - uses: actions/configure-pages@v6
      - uses: actions/upload-pages-artifact@v5
        with:
          path: dist
      - id: deployment
        uses: actions/deploy-pages@v5
```

Use one of the two, not both. GitHub Pages cannot set headers, so WASM [runs on one thread](#threads-for-wasm) there.

## Widget API

```ts
const widget = WebSLMWidget.mount(options);
widget.open();
widget.close();
widget.toggle();
widget.ask('Tell me about Hearth'); // opens the panel and asks
widget.setTheme('light');           // see Theming
widget.client;                      // the WebSLMClient
widget.destroy();
```

`options` takes everything in the SDK configuration below, plus:

| Option | Default | |
| --- | --- | --- |
| `position` | `'bottom-right'` | or `'bottom-left'` |
| `title`, `launcherLabel`, `greeting` | from the pack | Text in the widget |
| `suggestions` | from the pack | Starter prompts: `{ label, question }[]` |
| `open` | `false` | Start with the panel open |
| `theme` | `'dark'` | `'light'`, `'auto'` or your own tokens, see [Theming](#theming) |
| `container` | `document.body` | Where the widget is attached |
| `client` | new client | Share an existing client |

Enter sends, Shift+Enter adds a line, and Escape closes the panel. The ↺ button starts a new chat: it clears the messages and the conversation memory.

### Theming

`'dark'` is the default. `'auto'` follows the visitor's `prefers-color-scheme`, also when it changes. For your own look, override tokens of a built-in theme:

```ts
WebSLMWidget.mount({ theme: { base: 'light', accent: '#be123c', radius: '4px' } });
```

Or set the same tokens in the page's CSS, on the widget's element or anything above it:

```css
div[data-web-slm] {
  --web-slm-accent: #be123c;
  --web-slm-radius: 4px;
}
```

| Option | CSS property | |
| --- | --- | --- |
| `base` | – | `'dark'` (default), `'light'` or `'auto'`: where all other values come from |
| `bg` | `--web-slm-bg` | Panel and launcher |
| `surface` | `--web-slm-surface` | Input, buttons and starter prompts |
| `text`, `muted` | `--web-slm-text`, `--web-slm-muted` | Text and secondary text |
| `accent` | `--web-slm-accent` | Send button, visitor messages, links, focus rings |
| `accentText` | `--web-slm-accent-text` | Text on the accent color |
| `border` | `--web-slm-border` | |
| `radius` | `--web-slm-radius` | Panel corners. Needs a unit (`0px`, not `0`). Smaller parts scale with it; the launcher and badges stay round |
| `fontFamily` | `--web-slm-font-family` | |

Values from `theme` win over the page's CSS. `setTheme()` replaces the whole theme, so earlier overrides are gone. Page CSS applies to the light and the dark theme alike; check the contrast in both if you use `'auto'`.

## SDK

```ts
import { createWebSLM } from 'web-slm'; // or './src/index' in this repository

const slm = createWebSLM({ preloadOnIdle: false });

slm.subscribe(({ status, device, progress }) => console.log(status, device, progress?.percent));

// Instant answer: the model is not loaded yet.
const first = await slm.ask('What AWS experience does Brandon have?');
first.source; // 'instant-knowledge'

await slm.preload();
const second = await slm.ask('What AWS experience does Brandon have?', {
  onToken: (token, textSoFar) => console.log(textSoFar),
});
second.source; // 'slm'
```

| Method | |
| --- | --- |
| `preload(options?)` | Downloads and starts the model. Rejects if it cannot load, or if the device has too little memory or storage; `ignoreLimits: true` loads it anyway. `downloadBuiltInAI: true` lets Chrome download its own model instead. |
| `pausePreload()` / `resumePreload()` | Pauses and continues the download. It also continues after a closed tab or a lost connection, see [Storage](#storage). |
| `ask(question, options?)` | Options: `onToken`, `onPreview`, `signal`, `maxNewTokens`, `instantOnly`. |
| `getHistory()` | The questions remembered so far, with their references resolved. |
| `clearHistory()` | Forgets the conversation, see [Follow-up questions](#follow-up-questions). |
| `abort()` | Stops the current answer, which resolves with the checked part of the text. |
| `getStatus()` / `subscribe(listener)` | Current state, and changes to it. |
| `clearCache()` | Deletes downloaded model files, also unfinished ones. |
| `destroy()` | Stops the worker and releases everything. |

| Configuration | Default | |
| --- | --- | --- |
| `knowledge` | Brandon's portfolio | Your own `KnowledgePack` |
| `modelId` | `HuggingFaceTB/SmolLM2-360M-Instruct`, or 135M on phones and small devices | Any ONNX instruct model with q4 and q4f16 weights |
| `preloadOnIdle` | `false` | Download when the page is idle |
| `respectSaveData` | `true` | Skip the idle download when data saver is on |
| `topK` | `2` | Most knowledge entries given to the model |
| `maxNewTokens` | `220` | Longest model answer |
| `builtInAI` | `true` | Use Chrome's built-in model when it is ready |
| `shareAcrossTabs` | `true` | Run the model in one tab for all tabs. `false` by default with a `workerFactory` |
| `embeddings` | `false` | Also search by meaning, see [Search](#search) |
| `workerFactory` | built-in worker | Supply your own worker, or a mock |

The final `text` can differ from what was streamed: if generation fails or the answer is rejected, it is the knowledge pack's answer and `fallbackReason` says why.

`onToken` only delivers text whose details were checked, so chunks can arrive a little late. `onPreview` is called once with the knowledge pack's answer if the model has shown nothing after about 400 ms. Complete model answers carry `metrics`: `promptTokens`, `outputTokens`, `ttftMs`, `tokensPerSecond` and, for the downloaded model, `cachedPrefixTokens`.

Questions are cut to 2,000 characters, keeping the start and the end.

### Follow-up questions

The client remembers the last 8 questions and which entries answered them. "It", "that project", "tell me more", "the second one" or "#2" are replaced by names before the search, so that instant answers and models both understand them. `resolvedQuestion` in the answer shows the result.

```ts
await slm.ask('What projects has he built?');
const answer = await slm.ask('Tell me more about the second one');
answer.resolvedQuestion; // 'Tell me more about TidepoolHub'
slm.clearHistory();
```

The memory belongs to the client, is never stored, and does not contain the text of answers. For a follow-up, the model also gets the question before it. If a follow-up asks mostly about things the pack has no words for, the pack answers and says so. Without a client, pass a memory yourself:

```ts
const memory = createConversationMemory(pack);
answerFromKnowledge(pack, 'Tell me about Hearth', memory);
answerFromKnowledge(pack, 'What is it built with?', memory);
```

### Search

Entries are ranked with BM25. Typos in words the pack does not know are corrected (one edit from 4 letters, two from 6), and common synonyms such as "CV" and "résumé" are understood. Words that remain unknown are named in the answer: "I don't have verified information about “rates”, but this may help". "Did he work at …?" only matches employers from entries with the category `experience`.

`embeddings: true` adds a search by meaning and merges both rankings with Reciprocal Rank Fusion. It loads `TaylorAI/bge-micro-v2` (17 MB) in a second worker with the first question or `preload()`, and holds a question up for at most 150 ms. Entries that were found by meaning alone are only used for instant answers, never given to the model. **The gain is small:** in our test it found 5 of 14 paraphrased questions instead of 3. Adding aliases to your pack helps more.

```ts
createWebSLM({ embeddings: true });
createWebSLM({ embeddings: { modelId: 'Xenova/all-MiniLM-L6-v2' } });
createWebSLM({ embeddings: { embed: async (texts) => myVectors(texts), minSimilarity: 0.6 } });
```

With your own `embed` function, nothing is downloaded, but the function sees the visitor's questions. Keep it on the device if you want the [privacy](#privacy-and-offline-use) described below.

### Chrome Built-in AI

The client calls `LanguageModel.availability()` once. If the answer is `available`, the built-in model answers from then on, without a `preload()`. In any other state it is left alone: web-slm never starts Chrome's own download, which takes many gigabytes of disk space, unless you call `preload({ downloadBuiltInAI: true })` from a click handler. The state is in `getStatus().builtInAI`.

If the built-in model fails, the question is answered from the pack, and the next `preload()` loads the downloaded model. Set `builtInAI: false` to always use the downloaded one.

### Several tabs

The first tab that loads the model becomes the leader and runs it. Other tabs on the same origin send it their questions and get the streamed answer back; they need their own `preload()` call, which then finishes at once. When the leader closes, crashes or stops responding, the next tab takes over and loads the weights from the cache. `getStatus().tabRole` tells which is which.

This uses Web Locks and a `BroadcastChannel`, not a `SharedWorker`: shared workers have no WebGPU in several browsers and are missing in Chrome on Android. Where either API is missing, every tab runs its own model. Only the leader can pause the download.

### Repeated prompts

The worker keeps the attention states (KV cache) of the last prompt. A question about the same entry only has to process the part that differs, and starts much sooner; see [Performance](#performance). Questions about other entries only share the fixed instructions. With `int8` weights, an answer can be worded differently depending on what was reused, because the rounding depends on the tokens that are processed together.

### Device limits

The model is not loaded on devices with 2 GB of memory or less, on phones and tablets that do not report their memory, or when the browser has too little free storage. The state then has `blocked` set, the widget offers **Load anyway**, and instant answers keep working. Software-rendered WebGPU is treated as no WebGPU.

Without a `modelId`, phones and tablets with less than 8 GB, and computers that report less than 4 GB, get the 135M model. No phone has been tested yet.

### Storage

Weights are written to the browser's private file system (OPFS) while they arrive. If the tab closes or the connection breaks, the next `preload()` only downloads the rest. Where OPFS is missing, for example in some private windows, complete files go to the Cache API and interrupted downloads start over.

`preload()` also calls `navigator.storage.persist()`, so that the browser does not evict the model. Firefox asks the visitor. An idle preload never does this. `inspectModelCache()` returns `backend`, `persisted`, `bytes`, `partialBytes` and `modelIds`.

## Models

| Model | Tier | Memory | WebGPU with shader-f16 (q4f16) | WASM (int8) | WebGPU without it (q4) |
| --- | --- | --- | --- | --- | --- |
| `HuggingFaceTB/SmolLM2-135M-Instruct` | `compact` | 2 GB | 118 MB | 137 MB | 182 MB |
| `HuggingFaceTB/SmolLM2-360M-Instruct` (default) | `balanced` | 4 GB | 273 MB | 365 MB | 388 MB |
| `onnx-community/Qwen2.5-0.5B-Instruct` | `quality` | 4 GB | 483 MB | 512 MB | 786 MB |
| `onnx-community/Qwen3-0.6B-ONNX` | `desktop-gpu` | 8 GB | 570 MB | 618 MB | 919 MB |

All are licensed under Apache 2.0. `recommendModel(await detectCapabilities())` suggests one for the device; the SDK never picks a larger one than the default by itself.

- **135M makes more false statements** than the others. In our test it said that Brandon does not know Rust or Solidity, which the accuracy check cannot catch. Prefer instant answers where that matters.
- **Qwen3** gave the best answers in the same test. web-slm turns its thinking mode off.
- These answers were checked on WASM with `int8`. The `q4f16` files have not been run on a real GPU.

## Accuracy

Models this small make mistakes even with the right facts in front of them. These rules limit the damage:

- Questions the pack does not cover never reach the model.
- Entries marked `exact` (contact details, project and job lists) are always answered word for word from the pack.
- A model answer with a URL, email, handle, number or name that is not in its facts is replaced by the pack's answer. Such details are held back while streaming.
- Visitor text is stripped of chat-template tokens and fenced in `<visitor_question>` tags, which the instructions declare to be data.
- A model answer that repeats its instructions, contains a delimiter or speaks as somebody else is replaced too.

The fence is a hint to the model and not a guarantee. A wrong statement made of ordinary words can still get through, for example "No, he did not work on election systems", and so can an invented name that is the first word of a sentence. Mark an entry `exact` when that is not acceptable.

## Privacy and offline use

Questions and answers stay in the browser. Tabs of your site that share a model exchange them directly, without a server. Loading the model fetches files from the Hugging Face Hub, which sees an ordinary download request. Everything else, including the ONNX runtime, comes from your own site.

Instant answers and a downloaded model need no network. The demo also works offline after one visit: its Service Worker stores the page and the ONNX runtime, about 27 MB. The widget does not register one on your site. To do the same for a page that is served from the directory of `sw.js`, call `registerOffline()`; for other pages, add the files in `dist/` to your own Service Worker.

## Performance

WebGPU is strongly recommended. Expect to wait for a WASM answer to begin, in particular the first one.

### Threads for WASM

WASM uses one thread unless the page is cross-origin isolated. Then it uses up to four. Measured on 2026-12-23 on the same machine (8 vCPU Linux, headless Chrome 157, SmolLM2-360M int8), single runs:

| | One thread | Isolated, 4 threads |
| --- | --- | --- |
| First question, 386 prompt tokens: first token | 12.8 s | 5.7 s |
| Another question about the same entry, 367 of 385 tokens reused: first token | 1.2 s | 0.6 s |
| Tokens per second after that | 6.2 | 10.9–11.1 |

With q4, which was the default before, one thread needed 23.0 s for the first question and wrote 1.2 tokens per second.

To turn it on, serve the page **and** the files in `dist/` with these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

**Recommendation:** set them if you control the server and the page has no third-party embeds. Leave them out otherwise. They apply to the whole page: images, scripts and iframes from other origins stop loading unless they opt in, and popups such as login or payment windows lose their connection to the page. web-slm therefore never turns isolation on by itself. The model and runtime downloads work with these headers.

GitHub Pages cannot set headers, so pages there use one thread. Nothing has to be configured either way.

## Development

```bash
npm run dev        # demo with hot reload
npm run typecheck
npm test
npm run build      # dist/index.html and dist/web-slm.js
npm run build:lib  # dist-lib/, the npm package with types
npm run bench      # report: bundle sizes, latency, retrieval scorecard
npm run eval       # the same numbers against budgets, exits with 1 if one is missed
npm run preview    # serve dist/
npm run preview:pages  # serve dist/ at /web-slm/, like GitHub Pages
```

For CI, run this on every pull request:

```bash
npm ci && npm run typecheck && npm test && npm run build && npm run eval
```

`npm run eval` (also `npm run check:budgets`) takes under a second and needs a fresh build. It checks the retrieval scorecard, a p95 below 1 ms for instant answers, at most 30 KB for the SDK with widget and 175 KB for the worker (gzip), and the prompt fence. Parts that are loaded on demand are not in the 30 KB: tab sharing and stored files (with the model), Chrome's built-in model, and the search by meaning.

See [FEATURE_MAP.md](FEATURE_MAP.md) for the code layout, [TODO.md](TODO.md) for next steps and [AGENTS.md](AGENTS.md) for contributor rules.

## License

[MIT](LICENSE). The builds contain [Transformers.js](https://github.com/huggingface/transformers.js) (Apache 2.0) and [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT). The models have their own licenses on the Hugging Face Hub.
