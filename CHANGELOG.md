# Changelog

All notable changes to `shotgraph` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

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

[Unreleased]: https://github.com/YIbaikaishui/shotgraph/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/YIbaikaishui/shotgraph/releases/tag/v0.1.0
