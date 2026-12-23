# TODO

## P0: ship it

- [ ] Try the demo on real devices: a GPU with shader-f16 (the `q4f16` path), Safari, Firefox, and a phone.
- [ ] Deploy the demo to GitHub Pages.
- [ ] Add the widget to brandonbehbahani.github.io.
- [ ] Decide whether the portfolio uses `preloadOnIdle` or leaves the download to the visitor.

## P1: quality

- [ ] Benchmark models and quantizations: download size, time to first token, tokens per second, memory.
- [ ] Build a small answer-quality set and run it against each supported model. The prompt was tuned on SmolLM2 only.
- [ ] Check the knowledge pack against the portfolio's `src/data/` automatically, so the two cannot drift apart.
- [ ] Add browser tests for the widget and worker.
- [ ] Continue a download after a dropped connection with HTTP Range requests. Pausing works only while the connection and tab stay open.
- [ ] Tolerate typos in retrieval.

## P2: features

- [ ] Multi-turn conversation memory, so "what is it built with?" works after a question about a project.
- [ ] Service Worker caching of the page and runtime for full offline use.
- [ ] Self-hosted ONNX runtime files instead of jsDelivr.
- [ ] Publish to npm: separate library build, type declarations, remove `private`.
- [ ] Theming options for the widget.

## Dependencies

- [ ] Move to Transformers.js v4. The v3 line pulls in versions of `sharp` and `tar` that `npm audit` flags. They are used only in Node and are not part of the browser bundle.
