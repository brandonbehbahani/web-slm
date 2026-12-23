# TODO

The engineering roadmap. Work through the phases in order; items inside a phase are independent unless they say otherwise.

- Known gaps are executable: pin them in `tests/adversarial.test.ts` with `it.fails` or `it.todo`. Closing a gap breaks its `it.fails` test, which then becomes a plain `it`. None are pinned at the moment.
- `npm run bench` reports bundle sizes, instant-answer latency and the retrieval scorecard. `npm run eval` enforces budgets on them.
- Line numbers refer to the code as of 2026-12-23, before Phase 0. Finished work is in the [run log](#run-log).

## Baseline Measurements (2026-12-23)

Linux x86_64, 8 vCPU, 15 GiB RAM, headless Chrome against `vite preview`, without COOP/COEP headers.

### Bundle

| File in `dist/` | Raw | Gzip |
| --- | --- | --- |
| `assets/src-BixRS8AL.js` (main-thread SDK and widget) | 42,457 B (41.5 KB) | 16,040 B (15.7 KB) |
| `assets/worker-BPWzZGZS.js` (Transformers.js v3 worker) | 889,181 B (868.3 KB) | 219,996 B (214.8 KB) |
| `assets/ort-wasm-simd-threaded.jsep-B0T3yYHD.wasm` (ONNX Runtime Web) | 21,596,019 B (20.6 MB) | 5,068,907 B (4.8 MB) |
| `index.html` | 4,323 B | 1,733 B |
| `web-slm.js` | 290 B | 241 B |
| Demo JS and CSS | 8,398 B | 3,523 B |

Gzip sizes depend on the compressor. `npm run bench` uses Node's zlib and differs slightly from this table, so compare bench runs with bench runs.

### Environment

| Check | Result |
| --- | --- |
| `crossOriginIsolated`, `SharedArrayBuffer` | Both false, as on GitHub Pages and other static hosts without COOP and COEP. ONNX WASM silently runs on one thread, even with 8 cores. |
| `globalThis.LanguageModel` (Chrome Prompt API) | Present, not used by web-slm |
| Main-thread JS heap | 1.39 MB before load, 2.24 MB after load, 1.40 MB after generation. The heavy memory is in the worker and WASM heap. |

### Latency

Model: `HuggingFaceTB/SmolLM2-360M-Instruct`, q4, 390,052,544 B (about 390 MB), single-threaded WASM.

| Step | Result |
| --- | --- |
| Instant answer (`answerFromKnowledge`, 200 runs) | p50 0.0 ms, p95 0.1 ms, p99 0.6 ms |
| Cold download and init | 28,506.1 ms (28.5 s) |
| Warm reload from the Cache API | 2,270.9 ms (2.27 s, about 12.5x faster) |

| Question | First token | Total | Token events | Rate | Answer quality |
| --- | --- | --- | --- | --- | --- |
| What is TidepoolHub? | 11,861.7 ms (11.9 s) | 44,559.3 ms (44.6 s) | 27 | ~0.80/s | Repeated itself: "…is a Solidity ERC-1155 bonding-curve hub… It is a singleton Solidity ERC-1155 bonding-curve hub." |
| What is Hearth built with? | 14,576.7 ms (14.6 s) | 17,686.0 ms (17.7 s) | 5 (8 model tokens) | ~1.29 events/s (1.58 tok/s measured post-Phase 0) | Dropped most of the stack: "Hearth is built with Rust." |

**The rate counts token events, not model tokens.** `TextStreamer` holds text back until a space, so one event is roughly one word and can cover several tokens. The real tokens per second are higher and have not been measured. Phase 0 fixes the metric; do not compare these rates with other projects' tok/s.

No real GPU, Safari, Firefox or phone has been measured yet.

## Competitive Architecture Notes

What other projects do, and what we take from it.

| Source | Technique | What we adapt |
| --- | --- | --- |
| **WebLLM** (`@mlc-ai/web-llm`) | WebGPU kernels compiled ahead of time with TVM/MLC | Nothing directly: we stay on ONNX. It is the WebGPU speed to compare against. |
| | Paged KV cache and grammar/JSON output engine, C++ compiled to WASM | KV reuse for the stable part of the prompt (Phase 1). Constrained output that cites entry ids (Phase 3). |
| | One engine shared across tabs through a Service Worker or Web Worker | One model per origin instead of one per tab (Phase 1). |
| | `tensor-cache.json` splits weights below WebGPU's 1 GiB buffer limit | Check buffer limits before offering a larger model (Phase 2). |
| **Transformers.js v4** (Feb 2026) | WebGPU runtime rewritten in C++ on ONNX Runtime Web | The upgrade itself (Phase 1). |
| | Contrib operators `GroupQueryAttention`, `MatMulNBits`, `MultiHeadAttention` and `QMoE` (`com.microsoft.*`), with ~4x faster BERT embeddings | Prefer ONNX exports that use them (Phase 2). Makes local embeddings practical (Phase 3). |
| | Modular `models.js` for tree-shaking; no `sharp`/`tar` audit flags from v3 | Smaller worker, clean `npm audit` (Phase 1). |
| **Chrome Built-in AI** (`LanguageModel`) | On the web since Chrome 148, in extensions since 138. Local Gemini Nano with no download by the page. Desktop only: Windows 10/11, macOS 13+, Linux, Chromebook Plus, with 22 GB of free disk. `LanguageModel.availability()` reports its state. | Tier 0 ahead of WebGPU and WASM (Phase 1). |
| **wllama** and Chrome storage guidance | The Cache API restores a complete response fastest. OPFS (`navigator.storage.getDirectory()`) allows streaming random-access writes, so Range downloads can resume without a 300+ MB blob in memory. | OPFS for downloads in progress (Phase 2). |
| | `navigator.storage.persist()` and `estimate()` | Check the quota before a download and ask for persistence after it (Phase 2). |

What should set web-slm apart is none of these. It is a page that answers at once from verified facts, and a model whose checkable claims are tested against those facts. That is why Phase 0 closes the holes in that test before anything gets faster.

## Improvement Roadmap

### Phase 0: Immediate Wins, Security & Grounding Hardening

Small changes, no new dependencies.

- [x] **Do not trust the question as a source.** `src/client.ts:333` passes `${systemPrompt}\n${question}` to `findUnsupportedDetails`, so a number, email or link planted in a leading question passes when the model repeats it. Check against the facts only.
  - Done when: the "that only the question contains" tests are plain tests.
- [x] **Widen the grounding check.** The `CHECKABLE` pattern in `src/grounding.ts:2` misses bare domains (`github.com/fake`), single digits ("5 years"), upper-case schemes (`HTTPS://`) and invented names or employers. `src/grounding.ts:13` also compares substrings, so "26 users" is accepted because the facts contain "2026". Compare whole values. Names need their own rule, such as capitalised words that appear nowhere in the pack.
  - Done when: the five `Phase 0: rejects …` format tests are plain tests, list numbering is still ignored, and correct answers in the evaluation set are not rejected.
  - Known limit: a lone capitalised word that opens a sentence or list item ("Google hired him") is not reported, because it looks like any other opening word.
- [x] **Check text before showing it.** `src/client.ts:209-212` streams tokens, but grounding runs at `complete`, so a rejected answer flickers on screen first. Release text in checked segments.
  - Done when: `onToken` never delivers a detail that is later rejected.
- [x] **Check aborted answers.** `src/client.ts:334` skips the check when the visitor presses Stop, so the partial text keeps any invented link.
  - Done when: "checks the partial text of an aborted answer" is a plain test.
- [x] **Limit the question length.** Matching unknown words in `src/fallback.ts:205-207` takes quadratic time and repeats all of them in the answer. A question of 100,000 different words blocked Node for 13.6 s and returned 689,511 characters (measured 2026-12-23). In a browser this freezes the page.
  - Done when: "caps how much of a long question is repeated" is a plain test, and that same question returns without a visible freeze.
- [x] **Replace the timer in `yieldBetweenSteps`** (`src/worker.ts:154-163`). `setTimeout(resolve, 0)` before each forward pass is clamped to 4 ms once timers nest past depth 5. `MessageChannel` is not clamped. The gain is at most about 4 ms per step: invisible at today's WASM speed, but it matters once steps are fast.
  - Done when: abort still works during WASM generation in a real browser.
  - Verified in headless Chrome against real WASM generation (`aborted: true`, settled in `0.1 ms`).
- [x] **Measure real tokens.** Count tokens in the worker with `token_callback_function`, and report first-token time, tokens per second and prompt length.
  - Done when: the baseline table has true tok/s next to the event rate.
  - Verified in headless Chrome (`What is Hearth built with?`: `promptTokens: 479`, `outputTokens: 8`, `ttftMs: 13,349.5 ms`, `tokensPerSecond: 1.58 tok/s`).
- [x] **Show an instant preview while the model is slow.** After about 400 ms without checked text, `onPreview` delivers the pack's answer. The widget shows it until the model's answer is complete, and keeps it if the visitor stops.

### Phase 1: Runtime, Multi-Tier Inference & Throughput

Baseline to beat: first token in 11.9 s and 14.6 s on single-threaded WASM.

Result: beaten by threads (9.6 s) and by every follow-up question (0.3 to 2.3 s), but **not** by the first question on one thread, which got slower with v4 (13.5 s to 23.4 s) and is at 17.8 s with int8. See "Win back single-threaded WASM speed" below.

- [x] **Move to Transformers.js v4.** The v3 line pulls in versions of `sharp` and `tar` that `npm audit` flags. They are used only in Node and are not part of the browser bundle. Check the cache bucket name in `src/cache.ts`, the `env.remoteHost` fetch gate and the `forward` patch, which all rely on v3 behaviour.
  - Done when: `npm audit` is clean, the worker is no larger than 219,996 B gzip, and a real-browser run gives equal or better answers.
  - Verified: 0 vulnerabilities, worker 158,716 B gzip (from 221,301 B), same answer to the Hearth question. v4 keeps its own reference to `fetch`, so the download gate moved to `env.fetch`. The runtime file grew to 26.9 MB (from 21.6 MB).
- [x] **Chrome `LanguageModel` as Tier 0.** Detect it with `LanguageModel.availability()` in `src/device.ts:20-44` and prefer it when it is ready. Confirm where the API is exposed first: if it is missing in workers, this tier has to run from the client. Never start Chrome's own model download without the visitor asking. The same prompt and grounding check apply.
  - Done when: a supported Chrome answers without downloading weights, and every other browser behaves as today.
  - Verified with a stand-in for `LanguageModel` in real Chrome. The API is missing in workers, so it runs from the client. The test machine reports `unavailable`, so Gemini Nano itself has not been tried yet.
- [x] **Reuse the KV cache.** `src/worker.ts:264-273` processes the full prompt again on every turn, which dominates the wait for the first token. Keep `past_key_values` for the longest shared token prefix. The facts change with each question, so only the fixed instructions are shared at first; follow-up questions about the same entry gain the most (needs multi-turn, Phase 3).
  - Done when: a second question about the same entry starts measurably sooner, with identical output.
  - Verified: 293 of 320 tokens reused, first token after 0.9 s instead of 5.1 s (4 threads), identical text.
- [x] **Decide on threads for WASM.** Without COOP and COEP there is no `SharedArrayBuffer`. Options: document the headers for hosts that can set them, add the headers with a Service Worker on GitHub Pages, or accept one thread and give those visitors a smaller model. Isolation can break third-party embeds on the host page, so keep it opt-in.
  - Done when: threaded and single-threaded runs are measured on the same machine and the choice is written down in the README.
  - Decision: documented headers, opt-in, never set by web-slm. Without them it runs on one thread.
- [x] **Share one model between tabs.** Use a `SharedWorker` where it works, or a leader tab with Web Locks and `BroadcastChannel`. Check WebGPU support in shared workers on each browser first.
  - Done when: a second tab answers without loading a second copy, and closing the first tab does not break it.
  - Decision: Web Locks and `BroadcastChannel`. `SharedWorker` has no WebGPU in several browsers and is missing in Chrome on Android.
- [ ] **Win back single-threaded WASM speed.** ONNX Runtime 1.31, which v4 needs, runs q4 weights slower on the CPU than the 1.22 in v3: 24.1 s instead of 13.4 s for 480 prompt tokens, about 780 ms instead of 525 ms per token. 1.31.1 and 1.33.0-dev decode at the same speed. Graph optimization levels, the runtime without asyncify, and processing the prompt in chunks do not help. Probably [onnxruntime#33795](https://github.com/microsoft/onnxruntime/issues/33795): `MatMulNBits` has no WASM kernel.
  - Status: `int8` is now the default on WASM: 5.8 to 6.3 tok/s instead of 1.2, and better answers than q4, but the first question still takes 17.8 s. Numbers in the [run log](#run-log). Decoding is solved, the prompt is not.
  - Lead: a shorter prompt, or processing the 63 fixed instruction tokens right after loading.
  - Done when: the first question on one thread starts within 13.5 s, with equal answers.
- [x] **Recognise software GPUs.** `src/device.ts` accepts any adapter. Read `adapter.info` and treat a software adapter as "no WebGPU".

### Phase 2: Resilient Storage, Mobile Safety & Model Tiering

- [x] **Resume downloads after a dropped connection or closed tab** with HTTP Range requests. The gate in `src/worker.ts:36-78` only stalls a live response in memory, so pausing works only while the connection and tab stay open. Write chunks to OPFS, validate with the ETag before resuming, and check the final size.
  - Done when: closing the tab halfway and reopening it downloads only the rest.
  - Verified in Chrome by reloading halfway, against a local server and the real Hub, with identical SHA-256. The Hub's CDN ignores `If-Range`, so the ETag of every 206 is compared.
- [x] **Guard storage.** Compare `navigator.storage.estimate()` with the model size before starting, and call `navigator.storage.persist()` after the visitor opts in. `clearCache()` and `inspectModelCache()` must cover OPFS too.
  - Done when: too little space gives a clear message instead of a failed download.
  - `persist()` is only called for an explicit `preload()`. Headless Chrome declines it, so a granted request has only been seen in unit tests.
- [ ] **Tier models by device.** `src/device.ts` ignores `navigator.deviceMemory` and mobile limits, while tabs on iOS Safari and low-memory Android are killed at roughly 300-500 MB. The default q4 weights alone are about 390 MB. `deviceMemory` is not available everywhere, so treat unknown phones as small and stay on instant answers.
  - Done when: no tested phone reloads the tab when loading the model.
  - Status: devices with 2 GB or less, and phones that do not report their memory, stay on instant answers unless the visitor presses "Load anyway". Phones with less than 8 GB get the 135M model by default. Tests on real phones are open.
- [x] **Update the model list.** SmolLM2-135M and Qwen3-0.6B added, with ids, sizes, licences and answers checked. Gemma-3-1B has not been evaluated.
- [ ] **Benchmark models and quantizations**: download size, time to first token, tokens per second, memory.
  - Status: speed measured for SmolLM2-360M, answers for all four models on WASM. Memory, and `q4f16` on a real GPU, are open.
- [ ] **Make the 135M model safe enough for phones.** It denies skills that are in the facts, and the grounding check does not notice. Consider answering yes/no questions from the pack on that tier.
- [x] **Self-host the ONNX runtime files** instead of using jsDelivr.
- [x] **Work fully offline.** Cache the page and runtime with a Service Worker. Needs the self-hosted runtime.
  - Done when: after one visit, the demo loads and the model answers in airplane mode.

### Phase 3: Retrieval, Multi-Turn Memory & Evaluation Harness

Scorecard before this phase (`npm run bench`, small hand-written set): exact wording 6/6, typos 2/6, synonyms 3/6, multi-turn 0/4, out of scope 4/5. Now all are complete, see the [run log](#run-log).

- [x] **Tolerate typos in retrieval.** `src/fallback.ts:18-43` matches exact stems, so "TidepolHub" and "Solitidy" find nothing. Move to BM25 with a bounded edit distance, applied only to words the pack does not know.
  - Done when: typos score 6/6 with no loss in the other categories.
  - The edit distance alone turned "criminal" into "critical" and "love" into "live". Corrections are therefore limited to words the pack is about, and to edits that look like slips.
- [x] **Understand synonyms.** "Curriculum vitae", "uni" and "get hold of" find nothing. "Resume/CV" finds the right entry, but the answer opens by saying "see" is unverified, because filler words count as unknown. "Freelance rates" correctly says that rates are not covered.
  - Done when: synonyms score 6/6 and the filler-word test is a plain test.
- [x] **Stop accidental matches.** "Did he work at Google?" returns BreadCrumbMiami, because its stack lists the Google Maps API.
  - After "work at", "employed by" and the like, only names from experience entries count.
- [x] **Optional: local embeddings** next to BM25, if lexical fixes are not enough. Weigh the extra download against the scorecard gain.
  - Decision: available as `embeddings: true`, off by default. The scorecard is complete without them, and the gain on harder questions is small for 17 MB: 5 of 14 instead of 3.
- [x] **Multi-turn conversation memory**, so "what is it built with?" works after a question about a project, and "tell me more about the second one" works after a list. No history is sent today. Resolve the reference before retrieval, so instant answers benefit too.
  - Done when: multi-turn scores 4/4 and its `it.todo` entries are real tests.
- [x] **Fence the question.** Mark visitor text as data in the prompt and remove chat-template tokens such as `<|im_start|>`.
  - The fence alone does not stop a 360M model from playing a pirate, so answers that leave the role or repeat the instructions are also replaced.
- [ ] **Structured output.** Have the model name the entries it used, and check them. This also helps against repetition; a repetition penalty is ruled out in [AGENTS.md](AGENTS.md).
- [ ] **Stop false denials.** SmolLM2-360M answers "Did he work on election systems?" with "No", although the facts in front of it say otherwise. The grounding check cannot see this. The old prompt has the same problem. Consider answering yes/no questions from the pack, as planned for the 135M model.
- [ ] **Build a small answer-quality set** and run it against each supported model. The prompt was tuned on SmolLM2 only. Include the two baseline failures: the repeated TidepoolHub answer and the incomplete Hearth stack.
- [ ] **Check the knowledge pack against the portfolio's `src/data/` automatically**, so the two cannot drift apart.
- [ ] **Add browser tests** for the widget and worker.
- [x] **Set CI budgets** for bundle size, instant-answer latency and scorecard results. `npm run bench` only reports today.
  - `npm run build && npm run eval` exits with 1 when a budget is missed. There is no workflow file yet, because the token used for this work may not create one. A CI job needs `npm ci`, `npm run typecheck`, `npm test`, `npm run build` and `npm run eval`.

### Phase 4: Ship, Portfolio Integration & Packaging

- [ ] **Try the demo on real devices**: a GPU with shader-f16 (the `q4f16` path), Safari, Firefox and a phone. Add the results to the baseline.
  - Status: only Google Chrome 157 (headless, no GPU) exists on the development machine. No Firefox, WebKit or Playwright browser. Use the [checklist](#real-device-checklist).
- [x] **Make the demo ready for GitHub Pages.** It works at `/` and under `/web-slm/`, including the Service Worker and offline use. The README has a one-line deployment and a workflow file to copy.
- [ ] **Deploy the demo to GitHub Pages**, with [either way in the README](README.md#deploy-to-github-pages). Neither has been run yet.
- [x] **Add the widget to brandonbehbahani.github.io.** [Portfolio pull request #10](https://github.com/brandonbehbahani/brandonbehbahani.github.io/pull/10) (`feat/embed-web-slm-widget`, not merged) copies `dist/` into `public/web-slm/` and mounts the widget on `/` with `preloadOnIdle: false`.
- [x] **Add Idea Forge and the live demos to the knowledge pack.** Hearth and Place Brush link to their demos. Idea Forge comes from portfolio pull request #4, which is still open.
- [ ] **Once portfolio pull request #4 is merged, swap MavinDAO out.** Until then the pack keeps MavinDAO, which is on `master`, and Idea Forge is left out of "Projects Overview". Then:
  - remove `project-mavindao`, put Idea Forge in the overview, and update the tests and the scorecard question about MavinDAO;
  - check that <https://brandonbehbahani.github.io/demos/ideaforge/> works. It was a 404 on 2026-12-23, so **merge that pull request before the widget goes live**.
- [x] **Decide whether the portfolio uses `preloadOnIdle`** or leaves the download to the visitor.
  - Decision: `preloadOnIdle: false`. Instant Knowledge answers immediately with 0 MB of model download, and the visitor clicks **Load** for the local model. Brandon can set it to `true` in the snippet.
- [x] **Make the npm package ready**: `npm run build:lib` writes `dist-lib/` with type declarations, and `private` is gone. Tested as an installed tarball with TypeScript, Vite and webpack.
- [ ] **Publish to npm.** Check first that the name `web-slm` is free.
- [x] **Theming options for the widget**: `theme`, `setTheme()` and `--web-slm-*` properties, with a switcher in the demo.

#### Real-device checklist

On each device, open the deployed demo, press **Load Local SLM**, ask "What is Hearth built with?" and "What does it do?", and copy the inspector's "Last answer" into the run log.

- [ ] **Desktop with a real GPU**, Chrome or Edge: the inspector shows "Available, with shader-f16" and answers come from "WebGPU (q4f16)". Compare the answers with those on WASM.
- [ ] **Safari on macOS**: answers, resuming after a reload halfway through the download, the light theme. Safari before 26 has to load `ort-wasm-simd-threaded-*.wasm`, the file without asyncify.
- [ ] **Firefox**: answers, the prompt for persistent storage appears only after pressing Load, two tabs share one model.
- [ ] **iPhone**: instant answers first. No download without "Load anyway", then the 135M model, and the tab does not reload. The keyboard does not cover the input.
- [ ] **Android Chrome**: the same, and which model is chosen for the phone's memory.
- [ ] **All**: Dark, Light, Auto and Custom look right, Auto follows a change of the system setting, and the demo reopens in airplane mode.

## Run Log

### 2026-12-23: Phase 0 hardening

- Grounding compares whole links, addresses, values and names with the facts only. Neither the question nor the prompt's instructions count as a source.
- Streamed and aborted text contains checked details only.
- Questions are limited to 2,000 characters, keeping the start and the end. The answer repeats at most 8 unknown words.
- Added the instant preview, software GPU detection, memory and storage limits, `MessageChannel` yielding and token metrics.
- Checks: `npm run typecheck` (0 errors), `npm test` (205 passed, 9 expected Phase 3 fail, 3 Phase 3 todo), `npm run build`, and `npm run bench` all pass.
- Headless Chrome verification on `dist/` (0 console/page errors): software GPU detected (`webgpu: false, softwareGpuDetected: true`), 100k-word DoS finished in `5.1 ms` (671 chars output, down from 13.6 s / 689,511 chars), Shadow DOM widget Q&A passed, and real `SmolLM2-360M-Instruct` WASM run confirmed progressive preview (`previewFired: true`), real token metrics (`promptTokens: 479`, `outputTokens: 8`, `ttftMs: 13,349.5 ms`, `1.58 tok/s`), and `MessageChannel` mid-generation abort (`aborted: true` in `0.1 ms`).

### 2026-12-23: Phase 1 runtime, tiers and throughput

Same machine as the baseline, headless Chrome 157, `dist/`, SmolLM2-360M q4 from the cache. Single runs, not averages.

- **Transformers.js 4.3.2.** `npm audit`: 0 vulnerabilities (3 high before). Worker 554,359 B, 158,716 B gzip (v3: 891,460 B, 221,301 B). Main-thread SDK 56,919 B, 21,750 B gzip (before: 47,932 B, 18,395 B). ONNX runtime 26,861,777 B, 6,690,348 B gzip (before: 21,596,019 B, 5,087,104 B).
- **Tier 0**, **tab sharing**, **KV cache** and **WASM threads** as described in [FEATURE_MAP.md](FEATURE_MAP.md).

| Question | Reused tokens | One thread: first token, rate | 4 threads: first token, rate |
| --- | --- | --- | --- |
| Transformers.js v3: What is Hearth built with? | – | 13.48 s, 1.60 tok/s | – |
| What is Hearth built with? (first) | 0 of 479 | 23.43 s, 1.14 tok/s | 9.63 s, 3.55 tok/s |
| What does Hearth do? (follow-up) | 293 of 320 | 2.33 s, 1.18 tok/s | 0.92 s, 3.83 tok/s |
| What does Hearth do? (first) | 0 of 320 | – | 5.13 s, 3.78 tok/s |
| What is Hearth built with? (repeated) | 478 of 479 | 0.97 s, 1.15 tok/s | 0.29 s, 3.75 tok/s |

- **Regression:** the first question on one thread is about 74% slower than with v3, because of the newer ONNX Runtime. Follow-ups and threads more than make up for it; a single question on GitHub Pages does not.
- **Two tabs** (isolated): the second tab was ready as a follower in 2 ms with one worker in total, answered through the leader, and aborted in the middle of the prompt. After the leader closed, the open question was answered from the pack in 80 ms, and the follower had taken over and loaded the model in 2.5 s.
- **Tier 0** with a stand-in for `LanguageModel`: badge "Chrome Built-in AI", no worker started, an invented number never reached the screen.
- **Pause** held a real download at 5.2 MB, and resuming continued it.
- **WebGPU** on SwiftShader, with the software GPU check disabled in a copy of the build: v4 loads and answers, and reused 105 of 106 tokens (first token 3.1 s instead of 20.9 s). No real GPU has been measured.
- Checks: `npm run typecheck` (0 errors), `npm test` (281 passed, 9 expected Phase 3 fail, 3 Phase 3 todo), `npm run build`, `npm run bench` and `npm audit` pass. No console or page errors in any of the browser runs.

### 2026-12-23: Phase 2 storage, offline and model tiers

Same machine, headless Chrome 157, one thread unless noted. Single runs, no real GPU or phone.

SmolLM2-360M on WASM. The same seven questions for each dtype; the first token of the first two is listed.

| | q4 | q8 (`model_quantized`) | int8 (`model_int8`) | int8, final build | int8, final build, 4 threads |
| --- | --- | --- | --- | --- | --- |
| Download | 387,943,246 B | 364,564,671 B | 364,564,558 B | | |
| Cold load, warm load | 27.9 s, 2.4 s | 27.7 s, 2.1 s | 25.6 s, 2.1 s | 24.6 s, 1.9 s | 25.1 s, 1.6 s |
| First question, 479 tokens | 22.99 s | 17.52 s | 17.80 s | 17.79 s | 8.47 s |
| Follow-up, 293 of 320 reused | 2.27 s | 1.32 s | 1.30 s | 1.31 s | 0.67 s |
| Rate | 1.18–1.21 tok/s | 5.74–7.58 tok/s | 5.88–7.64 tok/s | 5.76–6.30 tok/s | 10.03–11.46 tok/s |
| Passed the grounding check | 7 of 7 | 7 of 7 | 7 of 7 | 4 of 4 | 4 of 4 |
| Wrong all the same | 1: "does not know Solidity" | 2: Solidity, availability | 0 | 0 | 0 |

- **int8 is the WASM default.** The first three columns use the code from before this phase, which kept weights in the Cache API. q8 is as fast; its two mistakes did not repeat with 4 threads, so the difference in answers between q8 and int8 may be chance.
- **int8 answers depend on what is reused.** The same question gave two different, both grounded, texts with and without reused tokens. With q4, reuse did not change the text (Phase 1).

Twelve other questions, 4 threads, at most 80 to 120 tokens, so not comparable with the table:

| Model | Passed the check | False statements that passed or were caught |
| --- | --- | --- |
| SmolLM2-135M int8 | 10 of 12 | Passed: knows neither Rust nor Solidity. Caught: "1 test" |
| SmolLM2-135M q4 | 11 of 12 | Passed: the same, and "not available for hire", with long repetitions |
| SmolLM2-360M q4 | 11 of 12 | Passed: knows neither Rust nor Solidity. Caught: "3 tests" |
| SmolLM2-360M int8, q8 | 11 of 12 each | Caught: "3 tests" |
| Qwen2.5-0.5B int8 | 9 of 12 | Caught: BreadCrumbMiami "developed by Google" |
| Qwen3-0.6B int8 | 12 of 12 | None noticed. Needs `enable_thinking: false`, or `<think>` text is shown |

- **Resume**, 137,147,867 B file, unmodified `dist/`: reloaded at 44.3 MB, continued with `bytes=41943040-`, paused, connection dropped, continued with `bytes=85327872-`, both 206. SHA-256 equal to the original. The next load used no network, and `clearCache()` emptied OPFS and the Cache API. The same against the real Hub, through its redirect and the CORS preflight.
- **No CDN:** the browser-wide network log has no jsDelivr, unpkg or cdnjs. Only the site, the Hub, and Chrome's own Google services.
- **Offline:** with the server stopped and DevTools offline, the demo reloaded, answered from the pack, loaded SmolLM2-360M from OPFS and answered with it (first token 10.8 s, 347 tokens).
- **Sizes:** worker 564,096 B, 161,827 B gzip (before: 554,359 B, 158,716 B). SDK 61,567 B, 23,482 B gzip (before: 56,919 B, 21,750 B). `sw.js` 1,226 B. `dist/` now also has the runtime for Safari before 26 (14,264,838 B), which is only downloaded there. The Service Worker stores about 27.5 MB (6.9 MB gzip) on the first visit to the demo.
- Checks: `npm run typecheck` (0 errors), `npm test` (360 passed, 9 expected Phase 3 fail, 3 Phase 3 todo), `npm run build`, `npm run bench` and `npm audit` (0 vulnerabilities) pass. No console or page errors in the browser runs.

### 2026-12-23: Phase 3 retrieval, memory and budgets

`npm run bench`, Node 24.24.0:

| | Before | After |
| --- | --- | --- |
| Exact wording | 6/6 | 6/6 |
| Typos | 2/6 | 6/6 |
| Synonyms | 3/6 | 6/6 |
| Multi-turn | 0/4 | 4/4 |
| Out of scope | 4/5 | 5/5 |
| Instant answer, p95 | 0.060 ms | 0.13 to 0.16 ms (0.08 ms in the 2,000 runs of `npm run eval`) |
| SDK and widget, gzip | 23.2 KB | 29.7 KB (budget 30) |
| Worker, gzip | 158.0 KB | 158.6 KB (budget 175) |
| Tests | 360 passed, 9 expected fail, 3 todo | 544 passed |

The bench now also counts caveats: an answer must not open with "I don't have verified information", except for "What are his freelance rates?", which the pack does not cover. All categories are complete.

- **The scorecard was used while tuning**, so 100% says little about new questions. Fourteen paraphrases that share few words with the pack ("Can he handle servers and hosting?") score 3/14 with words alone.
- **Typo corrections**, checked against about 2,100 common words of English technical text: the edit distance alone changed 281 of them, now 33, nearly all other forms of the same word.
- **Loaded on demand:** the search by meaning (`hybrid-*.js`) and the adapter for Chrome's built-in model (`builtin-*.js`). Without this, the SDK was over its budget. The budget does not count these two files.

Embeddings in headless Chrome, one thread. The same 14 paraphrases, and 10 questions without an answer:

| | Right entry | Nothing for out-of-scope questions | Until ready | Per question |
| --- | --- | --- | --- | --- |
| Words alone | 3/14 | 10/10 | – | 0.2 ms |
| `TaylorAI/bge-micro-v2`, 17.4 MB | 5/14 | 10/10 | 11.6 s | 4.4 ms |
| `Xenova/all-MiniLM-L6-v2`, 23.0 MB | 3/14 | 10/10 | 13.2 s | 8.0 ms |

- **Why so little:** "What's his SSN?" is as similar to an entry (0.62 to 0.69) as many good matches, so `minSimilarity` has to be strict. The thresholds were set on these same questions.
- **One vector per passage** puts the right entry first in 8 (bge) and 10 (MiniLM) of 14, instead of 6 with one vector per entry, before the threshold.

SmolLM2-360M int8 in headless Chrome. Single runs:

- **First question** ("What is Hearth built with?"), one thread: first token after 12.8 s, 386 prompt tokens (Phase 2: 17.8 s, 479 tokens). 4 threads: 5.7 s (8.0 s on the same day with the old build). The prompt is shorter although the instructions grew by 41 tokens, because loosely related entries are no longer added.
- **Follow-ups** reuse 339 to 376 of 409 to 441 tokens: first token after 1.7 to 1.8 s on 4 threads, next to a second browser.
- **Prompt wording** on 8 questions: old prompt 4/8, this fence 7/8, four other wordings 5 to 7/8. The one miss was the persona, which the check after generation now catches.
- **Earlier question in the prompt** on 6 follow-ups: 2/6 with the last two questions next to the new one, 6/6 with one question ahead of the instruction, 5/6 with none.
- **Still wrong:** "Did he work on election systems?" is answered with "No", and "When was it built?" about TidepoolHub with its libraries instead of 2026.
- **Widget:** follow-ups, "New chat" and hostile markup checked in Chrome. No console or page errors.
- Checks: `npm run typecheck` (0 errors), `npm test`, `npm run build`, `npm run bench` and `npm run eval` (15 of 15 gates) pass.

### 2026-12-23: Phase 4 theming, packaging and deploy readiness

Same machine, headless Chrome 157, one thread, no real GPU. Nothing was deployed or published.

| | Before | After |
| --- | --- | --- |
| SDK and widget, gzip | 29.7 KB | 28.8 KB (budget 30) |
| Worker, gzip | 158.6 KB | 158.6 KB (budget 175) |
| Tests | 544 passed | 553 passed |
| `npm run eval` | 15 of 15 | 15 of 15, instant answers p95 0.131 ms |

- **Bundle:** theming and Idea Forge brought the SDK back to 29.7 KB. Tab sharing (1.7 KB) and the code for stored files (1.5 KB) are now loaded with the model instead, so visitors who only get instant answers never download them. The budget does not count these files.
- **Theming**, checked through computed styles: Dark, Light, Custom, and Auto with the system setting changing while the page is open. `--web-slm-*` from the page's CSS reaches the shadow tree in spite of `all: initial !important`, both set on the host element and inherited from `:root`. The `theme` option wins over it, and `setTheme()` gives it back. The default keeps its colors, corners and shadows.
- **Subpath:** at `/` and `/web-slm/` on static servers, no failed requests, and the Service Worker's scope is that directory. Under `/web-slm/`, SmolLM2-360M int8 downloaded and answered three questions correctly in the widget. With the server stopped, the page reloaded, loaded the model from OPFS and answered again. A page at `/` that embeds `/web-slm/web-slm.js` with `preloadOnIdle: false` answered without requesting the worker, the runtime or a model.
- **npm package:** 10.6 MB packed, 41.9 MB unpacked, no dependencies, because Transformers.js is part of the worker file and moved to `devDependencies`. The installed tarball type-checks with `strict` under `bundler` and `nodenext`, with and without `skipLibCheck`. Node can import it.
- **Bundling the package** with Vite 8.4.5 and webpack 5.114.2: both copy the worker and runtime, and SmolLM2-135M loads and generates in Chrome. The first webpack build crashed in the worker, because it tried to resolve a file that ONNX Runtime only uses from disk; `vite.lib.config.ts` now hides that reference. The 135M answer to "What is Hearth built with?" was replaced by the grounding check.
- **Not checked:** Firefox, Safari, phones, a real GPU, and the deployment commands themselves.
- **Portfolio:** [brandonbehbahani.github.io pull request #10](https://github.com/brandonbehbahani/brandonbehbahani.github.io/pull/10), commit `a70d094`, embeds this build on `/`. `npm run verify` passes there. In headless Chrome, at 1440×900 (dark and light) and 375×812, the widget matched the site theme and followed the site's theme toggle. It answered Hearth, Idea Forge and availability questions from Instant Knowledge. Before Load, it requested only `web-slm.js` and the SDK chunk, with no external requests. The only console error was the existing `favicon.ico` 404.
- **Independent re-check:** at `/` and `/web-slm/`, no request failed, and the Service Worker scope was that directory. The Dark, Light, Custom and Auto buttons changed the computed styles. A `--web-slm-accent` set in page CSS reached the send button. With the server stopped, a reload under `/web-slm/` was served by the Service Worker and answered. The installed tarball type-checked with `strict` under `bundler` and `nodenext`, and `setTheme('neon')` was rejected.
