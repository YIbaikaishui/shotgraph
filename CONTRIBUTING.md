# Contributing to Shotgraph

Thanks for taking the time to contribute! This document explains how to set up the project, what we expect from changes, and how to get them reviewed.

## Code of conduct

Be respectful, assume good intent and keep discussions focused on the work. Harassment or discrimination is not tolerated.

## Getting started

Requirements: **Node.js ≥ 20** and npm.

```bash
git clone https://github.com/YIbaikaishui/shotgraph.git
cd shotgraph
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run demo
```

| Script | What it does |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit` with `strict`, `noUnusedLocals`, `noUnusedParameters`. |
| `npm run lint` | ESLint flat config + typescript-eslint (type-only imports enforced, no `any`). |
| `npm test` | Vitest — unit tests, state machines, QA verifier, rework loop, offline demo e2e. |
| `npm run build` | tsup → `dist/index.{js,cjs,d.ts,d.cts}` and `dist/testing.*`. |
| `npm run demo` | Offline four-path demo → `tmp/demo/` (no keys, no network). `scripts/demo.mjs` bundles `examples/demo.ts` into `.demo/` once and reuses it until `src/` changes. |

All five must pass before a pull request is merged. CI runs them on Node 20 and 22.

## Project principles

1. **A library, not an app.** No database drivers, vendor SDKs, ffmpeg bindings, HTTP clients or required environment variables in `src/`. Everything external goes through the four ports in `src/ports/types.ts`.
2. **Deterministic core.** Materialization, segmentation, token rewriting, QA verification and the rework loop are pure functions. Do not introduce clocks or randomness there; inject them when truly needed (see `InMemoryWorkflowStore`'s `clock` option).
3. **Prompts are product surface.** Every prompt template ships in Chinese (default) and English, uses the configurable brand name (never a hard-coded one) and keeps the JSON schemas in sync with the parsers.
4. **Type safety.** TypeScript strict mode; avoid `any` (`@typescript-eslint/no-explicit-any` is an error); prefer `import type` for types. Public types are exported from `src/index.ts` and covered by Zod schemas where they cross a trust boundary.
5. **No silent test weakening.** Tests assert behaviour, not snapshots of implementation details. Do not skip, delete or loosen assertions to make a change pass — fix the cause or explain the trade-off in the PR.
6. **Small public API.** New exports need a caller and a test. Avoid adding “just in case” options.

## Repository map

```
src/
  ports/              port interfaces + zero-dependency defaults
  runner/             plan / create / reference-fixed graphs + facade
  short-drama/        original planning, prompts (zh/en), draft building
  reference-video/    plot parser, segment planning
  reference-fixed/    fixed-template segmentation, prompts, draft building
  video-inspired/     frame sampling, character + portrait extraction, new-story planning
  shared/             materializer, reference tokens, prompt options, schemas, helpers
  agent/              multi-agent orchestrator + protocol helpers
  qa/                 verifyStoryboardWorkflow + runQaReworkLoop
examples/             demo.ts (npm run demo), quickstart.ts
scripts/              demo.mjs — fast esbuild-bundled launcher used by `npm run demo`
tests/                Vitest suites; fixtures/ holds the storyboard-template DSL fixture
docs/                 ports.md, adding-a-planning-mode.md, qa-verifiers.md
```

## Making a change

### Bug fixes

- Start with a failing test that reproduces the bug, then fix it. Mention the issue number in the PR description when one exists.
- If the bug is in QA scoring or rule coverage, add the issue code to `docs/qa-verifiers.md` when you introduce a new one.

### Features

- Open an issue or discussion first for anything that changes the public API, adds a port method, or adds a planning mode. [`docs/adding-a-planning-mode.md`](docs/adding-a-planning-mode.md) is the step-by-step guide for new modes.
- Update `README.md`, `README.zh-CN.md` (both are maintained), `docs/` and `CHANGELOG.md` (under “Unreleased”).
- Keep `examples/quickstart.ts` and the README quickstart block identical — both are checked in review.

### Prompt changes

- Provide both `zh` and `en` variants.
- Keep the JSON schema described to the model aligned with the parser that consumes it.
- If you touch `MockLlmPort` routing markers (`src/ports/defaults.ts`), run `npm run demo` to confirm every offline path still passes QA.

### Adding a port method

Ports are deliberately small. Prefer optional methods with a documented fallback (see `LlmPort.invokePlotParse`) over breaking changes. Never pass through internal framework objects (LangChain messages, class instances) across a port — use the plain data types in `src/shared/base-types.ts`.

## Coding conventions

- No semicolons; 2-space indentation; single quotes; trailing commas in multiline literals (matches the existing code).
- File names kebab-case (`plan-graph.ts`), types PascalCase, functions camelCase.
- Errors: throw `ShotgraphError(code, message)` with a stable `code` for anything a host may need to branch on; use plain `Error` only for internal invariants.
- Keep comments meaningful. Explain *why* (contracts, order guarantees, provider quirks), not *what* the next line does.
- Do not add runtime dependencies without prior discussion. `@langchain/core`, `@langchain/langgraph`, `@langchain/langgraph-checkpoint` and `zod` are the only runtime dependencies.

## Tests

- Framework: [Vitest](https://vitest.dev). Tests live in `tests/*.test.ts`; shared helpers in `tests/helpers.ts`.
- Use `shotgraph/testing` / `tests/helpers.ts` (`createTestEnv`, `buildOriginalFixture`, `captureRejection`) rather than hitting real services.
- Never call the network in tests. The default ports are deterministic; inject `MockLlmPort({ respond })` to simulate failures.
- For temp files, use `mkdtemp(path.join(os.tmpdir(), ...))` and clean up in `afterAll`.
- Keep tests fast: the whole suite should stay within a few seconds.

## Commit and pull request guidelines

- Keep commits focused; one logical change per commit.
- Suggested commit message style: `feat(qa): ...`, `fix(materialize): ...`, `docs(ports): ...`, `test(runner): ...`, `chore: ...`.
- PR description: what changed, why, how it was verified (paste the commands you ran), and any migration notes.
- Do not commit secrets, `.env` files, generated `tmp/` output or `dist/` (both are gitignored).
- By contributing you agree that your contributions are licensed under the [MIT License](./LICENSE).

## Reporting security issues

Do **not** open public issues for vulnerabilities. Follow [`SECURITY.md`](./SECURITY.md).
