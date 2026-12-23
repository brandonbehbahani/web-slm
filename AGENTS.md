# Contributor and agent guide

## Commands

```bash
npm install
npm run dev
npm run typecheck
npm test
npm run build
```

## Before you finish

1. `npm run typecheck`, `npm test` and `npm run build` must all pass.
2. If you changed `worker.ts`, the prompt or the widget, also load the model in a real browser and ask a few questions. The tests use a mock worker, so they cannot catch a broken model or bad answers.

## Rules

- **Never invent portfolio facts.** `src/knowledge/portfolio.ts` may only contain what is in `src/data/` of the brandonbehbahani.github.io repository. That includes links, dates, numbers and credentials. Leave out anything from private repositories.
- **Never commit build artifacts** (`dist/`, `node_modules/`), model files or secrets.
- **Never send questions or answers over the network.**
- **Never put model output into `innerHTML`.** Use `renderMarkdown`.
- Keep `@huggingface/transformers` imports inside `worker.ts`, so pages that never load the model never download it.
- Ask before adding a runtime dependency.

## Conventions

- Strict TypeScript and ES modules. Avoid `any`; explain unavoidable casts.
- Comments explain why, not what.
- The worker protocol lives in `src/types.ts`. Change both sides together.
- Do not add a repetition penalty to generation. It also penalizes the facts in the prompt and makes answers less accurate.
- A retrieval fix needs a test case in `tests/fallback.test.ts`.
- Update `FEATURE_MAP.md` when modules or data flow change.
