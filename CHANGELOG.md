# Changelog

All notable changes to `shotgraph` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Director work orders** — `planDirectorShoot` turns scenes plus continuity changes into review
  work orders (one scene review per scene, one continuity review per span between two state changes,
  one performance review per beat) with stable task ids; `DirectorSession` dispatches them
  idempotently (`<taskId>#1`, replayed on resume), records signed verdicts, keeps `approvedRevision`
  per shot, and re-opens only the shots a retake or edit touched; `buildDirectorRerun` converts
  confirmed re-shoots into node-attributed findings and reuses `planWorkflowRerun`. Verdicts are
  evidence-gated: no artifact means `reinspect` (never `approved`, never a regeneration), a declared
  observation contradicting the expectation forces `reshoot`, and an approval belongs to the revision
  the task was dispatched for. Exported from the package root, no new dependency.
- `examples/director-shoot.ts` — offline 20-shot / 4-scene demo: 8 work orders, an interrupted run
  resumed without re-dispatching, the glasses continuity case (shot 5 off, shot 18 on, only shot 12
  wrong) planned as `rerun: [video-shot-12, compose-final]` with 20 reusable nodes, and a retake that
  re-plans to zero reruns. No model call, no network, nothing written.
- `tests/director-plan.test.ts`, `tests/director-session.test.ts`, `tests/director-rerun.test.ts`
  (37 tests) covering the 20-shot plan, dispatch/resume idempotency, the evidence gate, revision-scoped
  approvals, re-review orders and the glasses acceptance case end to end.
- `docs/director-work-orders.md`, plus bilingual README sections describing work orders, the three
  verdicts, resume and revision rules, and the rerun bridge.

## [0.2.0] — 2026-12-28

Adds a standalone `shotgraph/qa` entry so the QA gate and rework loop can be embedded without the orchestration stack. The root entry keeps every export it had in `0.1.0`; `verifyStoryboardWorkflow`, `runQaReworkLoop`, `QA_RULES`, `DEFAULT_QA_OPTIONS` and `DEFAULT_QA_REWORK_MAX_ROUNDS` from `shotgraph/qa` are the same bindings as from `shotgraph`.

### Added

- **`shotgraph/qa` subpath entry** (`dist/qa.js` / `dist/qa.cjs` + `.d.ts` / `.d.cts`) exporting the QA gate and bounded rework loop without loading LangGraph or zod. The built entry has zero third-party value imports; the root entry still imports `@langchain/*` and `zod`, so `npm install shotgraph` continues to install them as `dependencies` — the saving is in runtime loading and bundling, not install size. Measured locally on Node 22.22.2 from the packed tarball installed into an empty project (one cold `node` process per sample, `await import(entry)`, 8 runs each): `shotgraph/qa` 2.4–3.9 ms (median 2.6) vs `shotgraph` 481–553 ms (median 507); `require('shotgraph/qa')` loads 0 `@langchain`/`zod` modules vs 456 for `require('shotgraph')`. `dist/qa.js` 9,373 B gzipped vs `dist/index.js` 61,887 B; the published `0.1.0` root (registry install, same method) measured 469–583 ms, i.e. unchanged in load time. The root bundle is ~1 KB gzipped larger than `0.1.0` because of the `character-reference-unresolved` QA rule already present in this working tree, not the subpath.
- `examples/qa-only.ts` — a dependency-free gate that reads `tmp/demo/*.workflow.json`, runs `verifyStoryboardWorkflow` from `shotgraph/qa` and exits non-zero on failure — 1 = a workflow failed the gate, 2 = artifacts not found (`npx tsx examples/qa-only.ts [dir]`). Compile-checked by `npm run typecheck`.
- `tests/qa-entry.test.ts` — asserts report parity between `shotgraph/qa` and the root export, the QA source closure staying free of bare specifiers, and the manifest/tsup/tsconfig wiring.
- `ShotgraphError` is exported from `shotgraph/qa` (it is thrown by `verifyStoryboardWorkflow` with `code: 'INVALID_QA_TARGET'`). With `splitting: false` the class is inlined per entry, so `instanceof` across entries is not guaranteed; match on `.code` (or `.name`) as documented.
- QA rule `character-references` now reports `character-reference-unresolved` when a `{{nodeId.field}}` placeholder in a video node's `config.image_url` / `config.image_urls` does not resolve to a real node, or — with `runtime` evidence — to a node that has not `succeeded`. Previously a dangling reference (e.g. character cards dropped by a host-side filter) passed at 100 as long as `@图片N` and `image_urls.length` agreed. This can fail graphs that used to pass; it is intended, and a referenced node's own failure still also produces `runtime-status-failed` (rule 2). Documented in `docs/qa-verifiers.md`.

### Changed

- `README.md` / `README.zh-CN.md`: new "embedding" section after the comparison table — which entry to import, how to drop the gate into an existing pipeline or CI, a four-port adapter sketch, measured load/bundle differences, and when a comparison project is the better fit (each with its official repository/package link).
- Version prepared locally as `0.2.0` in `package.json`, `package-lock.json` and the demo's reported version. `0.1.0` stays published on npm at commit `34257ae`; no tags were created for this release yet, and the changelog links point at commits instead of non-existent `releases/tag` pages.

### Fixed

- `extractJsonObject` now tolerates real model replies: it scans top-level balanced `{...}` spans with string / escape awareness, prefers the last complete object in a ` ```json ` fence (falling back to the whole reply), and skips prose brace examples and truncated spans instead of swallowing them into one greedy match. A 12-form reply matrix that failed 6/12 before now fails only on prose-without-JSON. Every input that parsed before returns the same value, including a bare `{}`.
- Documentation: `omniweave` is now described accurately in `README.md`, `README.zh-CN.md` and `docs/ports.md` — a provider-agnostic **media generation orchestration SDK** used by the **executor** to run the materialized `image` / `video` / `audio` generation nodes (fallback chains, async polling, budget guardrails, usage accounting). It is **not** a `MediaPort` implementation: probing, clipping and frame extraction stay with FFmpeg / ffprobe or another media adapter, and compose stays in the executor's renderer. The Mermaid architecture diagram, the ports table and the example code were rewritten accordingly, replacing non-existent calls with the real `createClient` / `ProviderTaskType` / `client.run` API (type-checked against both packages).

## [0.1.0] — 2026-12-27

First public release: a BYO-model, framework-agnostic AI video production harness built on LangGraph.

### Added

- **Runner facade** — `createShotgraphRunner(ports)` exposing `plan()`, `createAndStart()` and `createReferenceFixedAndStart()`.
- **Three LangGraph state machines**
  - `buildPlanGraph` — mode resolution (`original` / `reference_video` / `video_inspired`), planning nodes, model selection, `finalizePlan`.
  - `buildCreateGraph` — `validatePlan → prepareShotPlan → selectStoryboardModels → buildDraft → materializeWorkflow → createWorkflow → startWorkflow`, with automatic `cleanupDraft` when starting the persisted workflow fails.
  - `buildReferenceFixedGraph` — `validateModel → probeSourceVideo → resolveWindowAndSegments → buildSegmentPrompts → clipSegments → buildDraft → materializeWorkflow → createWorkflow → startWorkflow`, with `cleanupDraft` on start failure.
- **Domain planners**
  - Original short-drama planning with deterministic fallback plan and character-name → character-id resolution.
  - Reference-video edit planning with strict plot parser (`PlotParserError`, `PLOT_PARSE_FAILED`), window resolution and segment clipping.
  - Video-inspired new-story planning: dense frame sampling, character extraction, bounded-concurrency portrait extraction, new-story planning.
  - Reference-fixed template planning: deterministic 2–5 s segmentation, segment prompt polishing with template fallback, draft building.
- **Materializer** — `materializeAiShortStoryboard()` producing generated (character cards + primary image → video → compose), reference-edit (video-edit → compose) and video-inspired (image → video + audio → compose) graphs.
- **Character consistency toolkit** — tri-view character cards, reference-image budget constants (`MAX_VIDEO_REFERENCE_IMAGES = 3`, `MAX_SHOT_CHARACTER_REFERENCES = 2`), `@图片N角色名` token helpers (`buildReferenceOrder`, `rewritePromptRefs`, `buildCharacterReferenceText`, …).
- **Ports** — `LlmPort`, `ModelSelectionPort`, `MediaPort`, `WorkflowStorePort`; zero-dependency defaults in `shotgraph/testing`: `defaultModelSelector`, `MockMediaPort`, `InMemoryWorkflowStore`, `JsonFileExporter`, `MockLlmPort`, `createMockPorts`.
- **Deterministic QA gate** — `verifyStoryboardWorkflow(workflow, options?)` with five rules (`video-outputs`, `execution-status`, `shot-parameters`, `character-references`, `compose-graph`), structured `QaReport` (`passed`, `score`, `issues[]`, `rules[]`, `stats`), runtime evidence support and static mode.
- **Bounded rework loop** — `runQaReworkLoop({ initial, verify, rework, maxRounds })` with early stop on pass, hard rework cap, per-round history snapshots and captured rework errors.
- **Bilingual, white-labelled prompts** — Chinese (default) and English templates for storyboard planning, render prompts, plot parsing, character extraction, new-story planning, reference-fixed prompt polishing and the built-in multi-agent roles; configurable `brandName` (default `Shotgraph`), `locale` and `titlePrefix` via `PromptOptions`.
- **Multi-agent orchestrator** — `createMultiAgentOrchestrator` with `BUILTIN_SUPERVISOR_ROLE` / `BUILTIN_SUB_AGENT_ROLES` and builders for custom brands and English prompts, plus agent protocol helpers.
- **Schema validation** — Zod schemas for workflow nodes / edges / characters / project / shots, `WorkflowCreatePayload`, `StoredWorkflow`, `QaReport` and `ShortDramaPlanResult` (`workflowCreatePayloadSchema`, `storedWorkflowSchema`, `qaReportSchema`, `shortDramaPlanResultSchema`, …).
- **Offline demo** — `npm run demo` runs all four paths without keys, network or ffmpeg, verifies QA, demonstrates failure → rework → pass, and writes schema-validated JSON plus a self-contained `storyboard-preview.html` to `tmp/demo/`.
- **Examples** — `examples/quickstart.ts` (compile-checked) and `examples/demo.ts`.
- **Tooling** — ESM + CJS + `.d.ts` / `.d.cts` builds via tsup, strict TypeScript, ESLint flat config, Vitest suite, GitHub Actions CI on Node 20 and 22.

### Fixed

- Character card injection order now follows `shot.characterIds` for both `image_urls` and the `@图片N` numbering. Previously both were derived from the cast array order while cards were injected in `shot.characterIds` order, so a prompt that listed the second character first could bind `@图片1` to the wrong reference image. `materializeAiShortStoryboard` now derives both from one ordered list and caps injected cards at the character budget; QA rule `character-references` verifies the invariant.

### Security

- No vendor SDKs, no credentials, no network calls in the library. All external I/O goes through host-provided ports; `JsonFileExporter` reduces output names to a safe basename inside its output directory. See [`SECURITY.md`](./SECURITY.md).

[0.1.0]: https://github.com/YIbaikaishui/shotgraph/commit/34257aea972e0cd9d953e18202b1ff2172239eda
