# Shotgraph

**BYO-model, framework-agnostic AI video production harness — a TypeScript library built on LangGraph.**

[![npm version](https://img.shields.io/npm/v/shotgraph.svg)](https://www.npmjs.com/package/shotgraph)
[![CI](https://github.com/YIbaikaishui/shotgraph/actions/workflows/ci.yml/badge.svg)](https://github.com/YIbaikaishui/shotgraph/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org)
[![zero vendor SDKs](https://img.shields.io/badge/vendor%20SDKs-zero-4f46e5.svg)](#ports--bring-your-own-models)

English | [简体中文](./README.zh-CN.md)

---

## What is Shotgraph?

Shotgraph turns a story idea (or a reference video) into a **validated, executable node graph** for AI video production, then **gates the result** with a deterministic QA verifier and a bounded rework loop.

It is a **library**, not an app or a SaaS. You embed it in your backend/worker, bring your own LLM, model router, renderer (ffmpeg, cloud transcoder, TTS…) and database through four small ports. Shotgraph owns the hard orchestration parts that are annoying to rebuild:

- **Planning** — three LangGraph state machines for original stories, reference-video edits and video-inspired new stories, plus a fixed-template path for "keep the source camera rhythm, rewrite the content" edits.
- **Materialization** — deterministic conversion of beats + shots + characters into `image` / `video` / `audio` / `compose` nodes and edges, including character turnaround cards and **`@图片N角色名` prompt tokens that stay strictly aligned with `image_urls`**.
- **Failure hygiene** — if starting a persisted workflow fails, the created draft is cleaned up automatically.
- **Quality gate** — `verifyStoryboardWorkflow()` turns the five QA rules that usually live only inside a prompt into deterministic code, and `runQaReworkLoop()` drives verify → repair iterations under a hard `maxRounds` cap.
- **Rerun planning** — `planWorkflowRerun()` compares a caller-supplied attempt record against the current graph (input fingerprints, upstream artifact URLs, compose order, QA errors) and tells the host which nodes can be reused and which must rerun before paying for generation. Offline replay: `npx tsx examples/replay-shot.ts tmp/demo`.

Runtime dependencies are only `@langchain/core`, `@langchain/langgraph`, `@langchain/langgraph-checkpoint` and `zod`. No vendor SDK, no database driver, no ffmpeg binding, no network calls inside the library.

> **Optional pairing:** `omniweave` is a provider-agnostic **media generation orchestration SDK** (image, video and speech providers behind fallback chains, async submit → poll → cancel, budget guardrails and usage accounting). It lives **downstream in your executor**, not inside Shotgraph and not behind `MediaPort`: Shotgraph decides what to produce, materializes the graph and judges whether it passes; your executor can run the materialized `image` / `video` / `audio` generation nodes through omniweave. The two have **zero hard dependency** on each other — see [Optional: running generation with omniweave](#optional-running-generation-with-omniweave).

---

## Architecture

```mermaid
flowchart TB
  Host["Your app / API / UI / CLI"] --> Runner

  subgraph SG["shotgraph · TypeScript library"]
    Runner["createShotgraphRunner(ports)"]
    Plan["plan graph (LangGraph)"]
    Create["create graph (LangGraph)"]
    Fixed["reference-fixed graph (LangGraph)"]
    Mat["materializeAiShortStoryboard"]
    QA["verifyStoryboardWorkflow · 5 hard gates"]
    Loop["runQaReworkLoop · bounded by maxRounds"]

    Runner --> Plan
    Runner --> Create
    Runner --> Fixed
    Create --> Mat
    Fixed --> Mat
    Mat --> QA
    QA --> Loop
  end

  subgraph PORTS["Ports boundary · interfaces only"]
    Llm["LlmPort"]
    Sel["ModelSelectionPort"]
    Media["MediaPort"]
    Store["WorkflowStorePort"]
  end

  Plan --> Llm
  Plan --> Sel
  Plan --> Media
  Create --> Llm
  Create --> Sel
  Create --> Media
  Create --> Store
  Fixed --> Llm
  Fixed --> Sel
  Fixed --> Media
  Fixed --> Store

  Llm --> YourLLM["Your LLM / model router"]
  Sel --> YourCatalog["Your model catalog & pricing"]
  Media --> YourMedia["FFmpeg / ffprobe or media adapter · probe · clip · frames"]
  Store --> YourDB["Your database / object storage"]

  Runner -.->|"materialized payload.nodes"| Exec["Your executor · walks image / video / audio nodes"]
  Exec -->|"optional: run generation nodes"| Omni["omniweave SDK · provider fallback chains · task polling"]
  Exec -->|"compose node (e.g. ffmpeg)"| Final["Final video"]
  Exec -.->|"runtime evidence: status + artifact URLs"| QA
```

Three state machines, one materializer, one deterministic QA loop:

| State machine | Nodes (in order) | Purpose |
| --- | --- | --- |
| **plan** (`buildPlanGraph`) | `resolvePlanningMode` → `planOriginalStory` \| `planReferenceVideo` \| `planVideoInspired` → `selectStoryboardModels` → `finalizePlan` | Turn input into a segmented plan and attach model selection. |
| **create** (`buildCreateGraph`) | `validatePlan` → `prepareShotPlan` → `selectStoryboardModels` → `buildDraft` → `materializeWorkflow` → `createWorkflow` → `startWorkflow` → (`cleanupDraft` on start failure) | Persist a materialized graph and start it; never leave a zombie draft behind. |
| **reference-fixed** (`buildReferenceFixedGraph`) | `validateModel` → `probeSourceVideo` → `resolveWindowAndSegments` → `buildSegmentPrompts` → `clipSegments` → `buildDraft` → `materializeWorkflow` → `createWorkflow` → `startWorkflow` → (`cleanupDraft`) | Fixed-template reference edits with deterministic 2–5 s segmentation. |

---

## Quickstart (30 seconds)

```bash
npm install shotgraph
```

The snippet below is exactly [`examples/quickstart.ts`](./examples/quickstart.ts) — it runs offline as-is (`npx tsx examples/quickstart.ts`) and is compiled by `npm run typecheck`. In production, replace `createMockPorts()` with your own four ports.

```ts
import {
  createShotgraphRunner,
  runQaReworkLoop,
  verifyStoryboardWorkflow,
  type QaNodeRuntime,
  type WorkflowCreatePayload,
  type WorkflowNode,
} from 'shotgraph'
import { createMockPorts } from 'shotgraph/testing'

const USER_ID = 'user-1'
const STORY = '雨夜的天台上，两个多年未见的朋友终于把误会说开。'

// 1) Wire the four ports. `createMockPorts()` is a deterministic offline set; in production pass
//    your own { llm, modelSelection, media, workflow } implementations (see docs/ports.md).
const ports = createMockPorts()
const runner = createShotgraphRunner(ports)

// 2) Plan the storyboard (LangGraph plan machine → plan + model selection).
const plan = await runner.plan({
  userId: USER_ID,
  story: STORY,
  targetDuration: 60,
  aspectRatio: '9:16',
})

// 3) Materialize it into a node graph, persist it and start it (LangGraph create machine).
const started = await runner.createAndStart({
  userId: USER_ID,
  title: plan.title,
  story: STORY,
  summary: plan.summary,
  scene: plan.scene,
  tone: plan.tone,
  targetDuration: plan.targetDuration,
  shotDuration: plan.shotDuration,
  aspectRatio: '9:16',
  selectedModel: plan.selectedModel.value,
  beats: plan.beats,
  shotPlan: plan.shotPlan,
  characters: plan.characters,
  referenceCast: plan.referenceCast,
})
const stored = await ports.workflow.get(started.id)
if (!stored) throw new Error('workflow was not persisted')

// 4) Execute the node graph with your renderer, then write results back as runtime evidence.
//    Here every executable node simply reports a placeholder artifact.
async function renderPlaceholderGraph(payload: WorkflowCreatePayload): Promise<Record<string, QaNodeRuntime>> {
  const runtime: Record<string, QaNodeRuntime> = {}
  for (const node of payload.nodes) {
    if (node.type === 'text') continue
    runtime[node.id] = {
      status: 'succeeded',
      outputUrl: node.type === 'compose'
        ? `mock://exports/${node.id}.mp4`
        : `mock://artifacts/${node.id}.bin`,
    }
  }
  return runtime
}

const runtime = await renderPlaceholderGraph(stored.payload)

// 5) Run the deterministic QA gate before you compose or publish.
const report = verifyStoryboardWorkflow({ ...stored.payload, runtime })
console.log(`QA ${report.passed ? 'passed' : 'failed'} — score ${report.score}/100`)
for (const rule of report.rules) {
  console.log(`  ${rule.passed ? '✓' : '✗'} ${rule.ruleId}${rule.skipped ? ' (skipped)' : ''}`)
}

// 6) Optional: bounded verify → rework loop. `rework` receives the failed report and returns a
//    repaired candidate; the loop stops on the first pass and never exceeds maxRounds attempts.
async function renderNode(node: WorkflowNode): Promise<QaNodeRuntime> {
  return {
    status: 'succeeded',
    outputUrl: node.type === 'compose'
      ? `mock://exports/${node.id}.mp4`
      : `mock://artifacts/${node.id}.bin`,
  }
}

const repaired = await runQaReworkLoop({
  initial: { payload: stored.payload, runtime },
  maxRounds: 2,
  verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
  rework: async (candidate, failedReport) => {
    const next: Record<string, QaNodeRuntime> = { ...candidate.runtime }
    for (const issue of failedReport.issues) {
      const node = candidate.payload.nodes.find((item) => item.id === issue.nodeId)
      if (node) next[node.id] = await renderNode(node)
    }
    return { ...candidate, runtime: next }
  },
})
console.log(`rework loop: passed=${repaired.passed}, attempts=${repaired.reworkAttempts}, rounds=${repaired.totalRounds}`)
```

Prefer a terminal? `npm run demo` in a clone of this repository runs **all four paths offline** (no keys, no network, no ffmpeg), validates the QA gate, demonstrates a failure → rework → pass loop, and writes `tmp/demo/*.json` plus a self-contained `tmp/demo/storyboard-preview.html`.

Want your own models? Implement the four ports — see [`docs/ports.md`](./docs/ports.md) and the [Ports](#ports--bring-your-own-models) section below.

---

## Four production modes

| | **Original story** | **Reference video edit** | **Video-inspired new story** | **Reference-fixed template** |
| --- | --- | --- | --- | --- |
| Selection | no `referenceVideoUrl` | `referenceVideoUrl` + `creationIntent: 'adapt_video'` (or omitted) | `referenceVideoUrl` + `creationIntent: 'new_story_with_characters'` | call `createReferenceFixedAndStart()` |
| Required inputs | `story`, `targetDuration` (30 or 60) | + `referenceVideoUrl`, optional `selectedWindowStartMs/DurationMs`, `replaceIntent` | + `referenceVideoUrl`, optional `selectedImageModel` | `story`, `referenceVideoUrl`, `selectedModel`, optional window + `preferredVideoResolution` |
| Runner calls | `plan()` → `createAndStart()` | `plan()` → `createAndStart()` | `plan()` → `createAndStart()` | `createReferenceFixedAndStart()` |
| Planning | 1 LLM call (storyboard plan); if the call **throws**, a deterministic fallback plan is used | 1 multimodal LLM call (plot parse → segments + `renderPrompt` + analysis); invalid output raises `PLOT_PARSE_FAILED` | `extractDenseFrames(15)` → 1 LLM call (characters) → portrait extraction → 1 LLM call (new story) | deterministic segmentation → 1 LLM call (segment prompts); malformed response falls back to template prompts |
| Media port usage | — | `probeSourceVideo`, `clipSegments` | `probeSourceVideo`, `extractDenseFrames`, `extractFrameAtTimestamps` | `probeSourceVideo`, `clipSegments` |
| Graph shape | character cards + primary image → N video nodes (`image-reference`) → `compose` | N video nodes (`video-edit`, `sourceVideoUrl` = clipped segment) → `compose` | N × (`image` → `video`, optional `audio` when a shot has dialogue) → `compose` | N video nodes (`video-edit`, template prompt) → `compose` |
| `project.workflowMode` | `ai_short` | `ai_short` (with `referenceVideoUrl`) | `ai_short_video_inspired` | `ai_short_reference_fixed` |
| Character consistency | turnaround character cards, ≤ 2 cards per shot, `@图片N角色名` tokens | identity locked by the source video + `keepRules` / `lockedIdentityPolicy` | character `portraitUrls` injected into scene `image` nodes | cast is empty; subject continuity comes from the source clip |
| Typical shots | 4 × 8 s (30 s) or 6 × 10 s (60 s) | 3–12 continuous segments from the plot parser (≥ 1 s each) | model-defined (prompt suggests 3–10 shots of 3–8 s) | 2–5 s segments covering the window (e.g. 14 s → 5 + 5 + 4) |
| QA hotspots | rule 4 token alignment, per-shot duration = 8/10 s, compose order | `editInstruction` / `renderPrompt` / `sourceSummary` required at create time, compose order | audio `script` non-empty, portrait injection, compose order | window / segment durations, compose order |

`targetDuration` in the create input is a plain `number`: 30 or 60 for original stories, the segment sum (or model total) for the reference-driven modes. Reference-fixed asks you to pass an explicit model and validates it through `ModelSelectionPort.validateReferenceFixedModel`.

### Planning mode resolution

```
referenceVideoUrl blank?               → original
else creationIntent === 'new_story_with_characters' → video_inspired
else                                   → reference_video
```

---

## Character consistency & the reference-image budget

AI video models drift: the same character shows up with a different face three shots later. Shotgraph attacks this with **anchored identity**, not luck:

1. **One turnaround card per character.** For generated graphs (`ai_short`), `materializeAiShortStoryboard` creates a `charcard-N` image node with a tri-view prompt (front / side / back, same face, outfit, hairstyle and proportions). Every shot that features the character references this card instead of re-rolling the face per shot.
2. **A hard reference budget of 3 images.** `MAX_VIDEO_REFERENCE_IMAGES = 3`. Many multimodal video providers accept at most three reference images per request, and the primary frame (`config.image_url`) usually consumes one of those slots on the provider side. Shotgraph therefore budgets three URLs in `config.image_urls` and keeps the primary frame in its own `config.image_url` slot.
3. **Reserve one slot for the scene.** `MAX_SHOT_CHARACTER_REFERENCES = MAX_VIDEO_REFERENCE_IMAGES − 1 = 2`. At most **two** character cards are injected per shot; the remaining slot is reserved for project / scene references (e.g. a location or mood board). Characters beyond the budget are still described by name in the prompt, but do not take a reference slot.
4. **Numbered tokens, strictly in order.** Prompts never rely on "the second image is probably Bob". `rewritePromptRefs()` rewrites every `@角色名` into `@图片N角色名`, where `N` is the 1-based position of that character inside `config.image_urls` for that exact node. The order is derived from `shot.characterIds`, the same order used to inject character cards — so even if an LLM lists the second character first, token and image array cannot drift apart. The primary frame is **not** numbered.
5. **Enforced in QA.** Rule `character-references` re-parses every `@图片N…` token and rejects dangling indices (`@图片8` with two images), unknown labels, index / name conflicts, tokens pointing at characters the shot did not bind (face mix-ups), out-of-order tokens on `image-reference` nodes, and missing injections; it warns on orphan characters, over-budget casts and bare `@名字` that were never rewritten.

For the **video-inspired** mode, portraits extracted from the reference video are passed as `image_urls` on the scene `image` node (first frame generation), and the resulting `{{image-shot-N.output_url}}` becomes the video node's `image_url`. For **reference-video edit** and **reference-fixed** modes, identity comes from the clipped source segment plus `keepRules` and the per-shot identity policies — no character cards are fabricated.

> The token convention treats `@图片N…` as data, not as a provider feature: your renderer maps `image_urls` to whatever reference fields your model expects. The strict 1:1 order is what makes the mapping safe.

---

## Deterministic QA gate & bounded rework loop

The five hard metrics traditionally lived inside an "editor" prompt. Shotgraph ships them as a pure function:

```ts
import { verifyStoryboardWorkflow, runQaReworkLoop } from 'shotgraph'
// Gate-only process? import { verifyStoryboardWorkflow } from 'shotgraph/qa' — same bindings, no LangGraph or zod loaded.

const report = verifyStoryboardWorkflow({ ...storedWorkflow.payload, runtime })
// report.passed, report.score (0–100), report.issues[], report.rules[5], report.stats
```

| # | `ruleId` | What it checks (defaults) |
| --- | --- | --- |
| 1 | `video-outputs` | Every `video` node has runtime evidence with a non-empty, accessible output URL (`outputUrl`, or `outputs.output_url` / `video_url` / `url`); unresolved `{{...}}` placeholders are invalid. Without `runtime`, the rule is reported as a skipped warning. |
| 2 | `execution-status` | Every `image` / `video` / `audio` / `compose` node exists in `runtime` with `status: 'succeeded'`; optional `tasks[]` must all be succeeded and point at real nodes; runtime entries for unknown nodes only warn. Without `runtime`, skipped warning. |
| 3 | `shot-parameters` | Project and node aspect ratios are in the supported set and agree; video durations are finite and within 1–15 s; shot durations match their linked video nodes; a 30 s / 60 s original story must be 8 s × 4 or 10 s × 6; image/video prompts are non-empty and 12–4000 chars; audio nodes have a non-empty TTS `script`. |
| 4 | `character-references` | `@图片N` tokens stay within `image_urls`, use known labels (declared characters or `项目参考`), have no index/name conflicts, only reference characters bound to that shot, and — on `image-reference` nodes — appear in `shot.characterIds` order with every bound character injected. `{{nodeId.field}}` placeholders in `image_url` / `image_urls` must resolve to real nodes (and, with `runtime`, to succeeded ones). Orphans, over-budget casts and un-rewritten bare `@名字` are warnings. |
| 5 | `compose-graph` | More than one video node requires exactly one `compose` node; `config.inputNodeIds` and the incoming edges both match the video nodes in shot order; `compose_mode` is `concat`; with `runtime`, every input and the compose node itself must have succeeded with a valid output. |

**Scoring:** `score = clamp(0, 100, 100 − 20 × errors − 5 × warnings)`; `passed` is true when there are zero error-severity issues. In static mode (no `runtime`) rules 1 and 2 emit one warning each, so a structurally perfect graph scores 90 until execution evidence is attached.

**Rework loop:** `runQaReworkLoop({ initial, verify, rework, maxRounds })` verifies the candidate, stops immediately on the first pass, and otherwise calls `rework(candidate, report, attempt)` at most `maxRounds` times (default 2). It returns `{ passed, final, finalReport, totalRounds, reworkAttempts, stoppedReason, history, error? }` with `stoppedReason: 'passed' | 'max-rounds' | 'rework-error'`; each history entry keeps the exact candidate and report of that round. A throwing `rework` is captured as `rework-error`; a throwing `verify` propagates. See [`docs/qa-verifiers.md`](./docs/qa-verifiers.md) for every issue code.

```ts
const result = await runQaReworkLoop({
  initial: { payload, runtime },
  maxRounds: 2,
  verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
  rework: async (candidate, report) => repairFlaggedNodes(candidate, report, renderer),
})
```

**Rerun planner:** `planWorkflowRerun(payload, attempt, report?, { reusePolicy })` (from `shotgraph/qa` or the root) compares a caller-supplied attempt record (`runId`, `workflowId`, `nodes[id].fingerprint`, recorded outputs) with the current graph and returns `{ valid, blockers, rerun[], reuse[], blocked[], skipped[], nodes[], counts }`. Missing history is never backfilled from the new config, a mismatched workflow id refuses reuse, changed inputs / replaced upstream artifacts / compose order changes invalidate every downstream consumer, and dangling references or dependency cycles are blocked explicitly. `reuse: 'never'` forces everything to rerun. Reuse is a cost decision, not a reachability or output-equality guarantee. Details and the full reason-code table: [`docs/qa-verifiers.md`](./docs/qa-verifiers.md#rerun-planning-planworkflowrerun-and-nodefingerprint).

```bash
npx tsx examples/replay-shot.ts tmp/demo   # reuse 9 · rerun video-shot-5 + compose-final · valid: true
```

Local repairs stay in the same attempt: `recordNodeRetries(payload, attempt, plan.rerun, runtime)` records only the rerun nodes at the attempt's own `attemptNumber`, and `carryForwardAttempt(attempt, applied)` keeps every untouched node's recorded evidence verbatim (refusing a different `attemptNumber`). Re-planning the demo after repairing `video-shot-5` + `compose-final` gives `valid: true`, `reuse 11`, `rerun 0`; `report.json` exposes this as `rework.repairedAttempt` and `rework.postReworkPlan`.

---

## Director work orders — who checked the shot, and what really reruns

The rerun planner answers *what may I reuse?*. It cannot answer *who looked at this shot, at which
revision, and was there anything to look at?* — the part of a short drama that fails in the seams: the
character takes her glasses off in shot 5, the model puts them back on in shot 12, a shot is rewritten
after it was approved, an interrupted render either pays for finished shots twice or ships half a cut.

```ts
import { buildDirectorRerun, createDirectorSession, planDirectorShoot } from 'shotgraph'

const plan = planDirectorShoot({
  workflowId: stored.id,
  scenes: [{ id: 'S1', shotIds: ['video-shot-1', /* … */ 'video-shot-5'] }, /* S2..S4 */],
  continuity: [
    { shotId: 'video-shot-5', feature: 'glasses', state: 'off' },
    { shotId: 'video-shot-18', feature: 'glasses', state: 'on' },
  ],
})

// Inject the specialists you actually run: a scene agent, a continuity agent, a performance agent.
const session = createDirectorSession(plan, { reviewers })
await session.review(['continuity-glasses-after-video-shot-5'], evidence)

const { plan: rerun, settled, awaitingReviewShots } = buildDirectorRerun({
  plan, state: session.state, payload: stored.payload, attempt: recordedAttempt,
})
```

- **Work, not a resident agent.** `planDirectorShoot` derives 4 scene reviews, one review per continuity
  span (shots 6..17 must keep `glasses: off`) and one performance beat per state change — 8 orders for
  20 shots. Task ids are stable, so a plan stored last week still matches the session that resumes it.
- **Three verdicts, and only three.** `approved` (artifact shows it is right), `reshoot` (a problem was
  confirmed *in the artifact*), `reinspect` (cannot judge yet). `artifacts: []` forces `reinspect` even if
  the agent said `approved`, a declared observation (`glasses:on`) that contradicts the expectation forces
  `reshoot`, and a result must be signed by the reviewer it came from.
- **Resume never re-dispatches.** `dispatch` returns `task#1` and replays the same id after a restart;
  `redispatch` is the explicit way to get a second order. `serialize()` / `resumeDirectorSession()` round
  trip through JSON and validate the plan, workflow id and follow-ups.
- **Approvals belong to a revision.** `applyShotRevision('video-shot-3', 2)` drops shot 3's approval and
  leaves the other 19 untouched; a review dispatched before an edit approves the old revision, not the new one.
  `reopen('video-shot-12')` creates narrowed follow-up orders for the completed reviews that covered it.
- **One confirmed re-shoot, minimal spend.** The glasses case plans `rerun: [video-shot-12, compose-final]`
  with `reuse: 20` nodes; after the retake is reviewed it is `rerun: []`, `settled: true`, 20/20 approved.
  A shot whose review has no artifact is **not** approved and **not** scheduled for generation — it lands in
  `awaitingReviewShots` and keeps `settled: false`, where a host that gates on QA alone would have shipped it.

The report handed to `planWorkflowRerun` is director-sourced (`rules: []`, `director-reshoot-*` codes, the
reviewer named in the message); it is not a `verifyStoryboardWorkflow` verdict and no model is claimed to have
watched the footage. Run it offline: `npx tsx examples/director-shoot.ts`. Full reference:
[`docs/director-work-orders.md`](./docs/director-work-orders.md).

---

## Offline demo

```bash
git clone https://github.com/YIbaikaishui/shotgraph.git && cd shotgraph
npm install
npm run build   # also pre-bundles the demo
npm run demo
```

Output (about 0.1–0.3 s of actual work, well under 5 s end-to-end):

```
Shotgraph v0.2.0 — offline demo (no API keys, no network)
  ✓ original         wf-0001  11 nodes / 21 edges  QA 100/100 passed  Shotgraph - 宿舍夜谈
  ✓ reference_video  wf-0002   5 nodes /  4 edges  QA 100/100 passed  Shotgraph - 参考视频改编 - ...
  ✓ video_inspired   wf-0003  10 nodes /  9 edges  QA 100/100 passed  Shotgraph - 夜行新章
  ✓ reference_fixed  wf-0004   4 nodes /  3 edges  QA 100/100 passed  Shotgraph - 保留原片的运镜节奏 ...
  ✓ rework loop      wf-0001  injected "video node video-shot-5 is marked failed and has no output"
      round 0: QA 40/100 (3 errors) → automatic rework attempt 1 → round 1: QA 100/100 passed
```

Artifacts written to `tmp/demo/` (gitignored):

| File | Content |
| --- | --- |
| `<mode>.plan.json` | `ShortDramaPlanResult` validated with `shortDramaPlanResultSchema` (original, reference_video, video_inspired) |
| `<mode>.workflow.json` | `StoredWorkflow` validated with `storedWorkflowSchema` — the full node graph |
| `<mode>.qa.json` | `QaReport` validated with `qaReportSchema` |
| `original.attempt.json` | The recorded failed `video-shot-5` attempt: per-node status, artifact URL, `fingerprint` and resolved `inputs` — evidence for `planWorkflowRerun` / `examples/replay-shot.ts` |
| `report.json` | Cross-mode summary, rework rounds, post-rework evidence + zero-rerun plan (`rework.repairedAttempt`, `rework.postReworkPlan`) and file list |
| `storyboard-preview.html` | Self-contained preview: storyboard cards with inline SVG placeholder frames, node-topology SVG + edge list, character / `@图片N` tokens, QA report, and the rework timeline. No scripts, no external requests. |

The rework demonstration deliberately breaks `video-shot-5` in the original workflow's runtime: round 0 reports `video-output-missing`, `runtime-status-failed` and `compose-input-not-ready` (score 40). The rework callback regenerates only the flagged node and re-composes; round 1 passes at 100.

---

## Ports — bring your own models

`createShotgraphRunner(ports)` needs exactly four interfaces (types exported from the package root):

| Port | Methods | Typical implementation |
| --- | --- | --- |
| `LlmPort` | `invokeStoryboardPlan(messages)` · optional `invokePlotParse(messages)` (falls back to `invokeStoryboardPlan`) | Your chat / multimodal model. Messages are plain `{ role: 'system' \| 'user', content }` with `text`, `image_url` and `video_url` parts. |
| `ModelSelectionPort` | `planStoryboardVideo(input)` · `validateReferenceFixedModel(input)` | Your model catalog, pricing and route rules. |
| `MediaPort` | `probeSourceVideo` · `clipSegments` · `extractDenseFrames` · `extractFrameAtTimestamps` · optional `portraitExtractionConcurrency` | FFmpeg / ffprobe, a transcoder service or a media adapter (source probing, clipping, frame extraction). Not omniweave — see below. |
| `WorkflowStorePort` | `create` · `start` · `delete` · `get` · `list` | Your database / object storage. The state machines only call `create`, `start`, `delete`. |

`shotgraph/testing` ships dependency-free defaults for tests, demos and prototypes:

- `defaultModelSelector` / `createDefaultModelSelector()` — deterministic cost-aware selection (`mock-video-standard`, `mock-video-pro`).
- `MockMediaPort` — deterministic probe (with optional `mock://` URL hints), clip URLs and lightweight inline SVG placeholder frames.
- `InMemoryWorkflowStore` — full store with `create/start/delete/get/list`, ownership checks and injectable clock.
- `JsonFileExporter` — safe JSON artifact writer (`exportJson`, `exportWorkflow`, `exportWorkflows`).
- `MockLlmPort` — deterministic schema-valid JSON for every planning call, with a `respond` hook for overrides and failures.
- `createMockPorts()` — all of the above wired together.

Full contracts, error behaviour and execution notes (including omniweave): [`docs/ports.md`](./docs/ports.md).

### Prompt language & white-labelling

Every prompt template is available in Chinese (reference quality bar, default) and English, with a configurable brand name (default `Shotgraph`):

```ts
const plan = await runner.plan({
  userId: 'u1',
  story: 'A reunion on a rainy rooftop',
  targetDuration: 60,
  promptOptions: { locale: 'en', brandName: 'Acme Studio', titlePrefix: 'Acme - ' },
})
```

`promptOptions` is accepted by planning and creation inputs (and `PrepareReferenceFixedInput`), and the exported builders (`buildBuiltinAgentRoles`, `buildSupervisorRole`, `buildSubAgentRoles`, `buildSystemPrompt`, `buildUserPrompt`, `buildRenderPrompt`, `buildPlotParserMessages`, `buildCharacterExtractionMessages`, `buildNewStoryMessages`, `buildReferenceFixedSegmentPrompts`) accept `PromptOptions` directly. `BUILTIN_SUPERVISOR_ROLE` / `BUILTIN_SUB_AGENT_ROLES` are the default Chinese roster for `createMultiAgentOrchestrator`.

---

## Optional: running generation with omniweave

[`omniweave`](https://github.com/YIbaikaishui/omniweave) is a provider-agnostic **media generation orchestration SDK** for TypeScript: it wraps image, video and speech providers — several bundled adapters plus your own `defineProvider` plugins — behind one task contract with declarative fallback chains, async submit → poll → cancel execution, budget guardrails and usage accounting. Shotgraph names no providers anywhere; the adapter table lives in omniweave's own docs.

The boundary between the two libraries is clean:

| Concern | Owner |
| --- | --- |
| Story planning, prompt templates, node-graph materialization, the five-rule QA gate and the bounded rework loop | **shotgraph** |
| `MediaPort` — probing, clipping and frame extraction from source videos | **FFmpeg / ffprobe or a media adapter** (not omniweave) |
| Executing the materialized `image` / `video` / `audio` **generation** nodes, with provider fallback chains | **your executor**, optionally backed by **omniweave** |
| The final `compose` node (concatenation) | **your renderer** (e.g. ffmpeg); omniweave's bundled adapters generate media and do not implement `COMPOSE_VIDEO` |

After `createShotgraphRunner` returns a materialized graph, your executor walks `payload.nodes` and translates each generation node into an omniweave task. The sketch below uses only omniweave's real public API (`createClient`, `ProviderTaskType`, `client.run`, `defineProvider`) and is type-checked against both packages. Provider identifiers are deliberately generic (`./omniweave-models.json`, `OMNIWEAVE_SPEECH_PROVIDER`); substitute the bundled adapter or plugin names you registered.

```ts
import { createClient, ProviderTaskType, type ProviderTask } from 'omniweave'
import type { QaNodeRuntime, WorkflowNode } from 'shotgraph'

// Catalog mode: logical model ids -> ordered provider fallback chains (image / video).
// All bundled adapters are registered by default; plugins add your own.
const media = createClient({ catalog: './omniweave-models.json' })

// omniweave has no catalog route for TEXT_TO_SPEECH: speech uses direct-provider mode, so name the
// TTS provider you registered (a bundled speech adapter or your own `defineProvider` plugin).
const speechProvider = process.env.OMNIWEAVE_SPEECH_PROVIDER ?? 'speech'
const tts = createClient({ defaultProvider: speechProvider })

function resolveRef(value: string | undefined, runtime: Record<string, QaNodeRuntime>): string | undefined {
  if (!value) return undefined
  return value.replace(/\{\{\s*([A-Za-z0-9_-]+)\.(output_url|audio_url)\s*\}\}/g, (_match, nodeId: string, field: string) => {
    const entry = runtime[nodeId]
    const url = field === 'audio_url' ? entry?.outputs?.audio_url ?? entry?.outputUrl : entry?.outputUrl
    if (!url) throw new Error(`runtime["${nodeId}"] has no ${field} yet`)
    return url
  })
}

function toProviderTask(node: WorkflowNode, logicalModel: string, runtime: Record<string, QaNodeRuntime>): ProviderTask | undefined {
  const config = node.config
  const refs = (values?: string[]) => (values ?? []).map((v) => resolveRef(v, runtime)).filter((v): v is string => Boolean(v))

  if (node.type === 'image') {
    const primary = resolveRef(config.image_url, runtime)
    const imageUrls = refs(config.image_urls)
    return {
      id: `${node.id}-image`,
      type: primary || imageUrls.length > 0 ? ProviderTaskType.IMAGE_TO_IMAGE : ProviderTaskType.IMAGE_GENERATION,
      model: logicalModel,
      input: { prompt: config.prompt ?? '', size: '1024x1024', imageUrl: primary, imageUrls },
    }
  }

  if (node.type !== 'video') return undefined
  const prompt = config.prompt ?? ''
  const primary = resolveRef(config.image_url, runtime)
  const references = refs(config.image_urls)
  const sourceVideoUrl = resolveRef(config.sourceVideoUrl, runtime)
  const common = {
    prompt,
    duration: config.duration,
    aspectRatio: config.aspect_ratio,
    resolution: config.resolution,
    audioUrl: resolveRef(config.audio_url, runtime),
  }

  if (config.mode === 'video-edit' && sourceVideoUrl) {
    return {
      id: `${node.id}-video`,
      type: ProviderTaskType.VIDEO_TO_VIDEO, // omniweave routes this to the video-edit chain
      model: logicalModel,
      input: { ...common, sourceVideoUrl, imageUrl: primary, imageUrls: references },
    }
  }

  // omniweave flattens imageUrl + imageUrls into ONE ordered list (imageUrl first). Shotgraph's
  // @图片N tokens are 1-based over config.image_urls only, so numbered prompts put references first.
  const imageInput = /@图片\d+/.test(prompt)
    ? { imageUrl: references[0] ?? primary, imageUrls: references.slice(1) }
    : { imageUrl: primary ?? references[0], imageUrls: references }
  return {
    id: `${node.id}-video`,
    type: ProviderTaskType.IMAGE_TO_VIDEO,
    model: logicalModel,
    input: { ...common, ...imageInput },
  }
}

// Returns the runtime evidence QA expects for one node.
export async function executeGenerationNode(
  node: WorkflowNode,
  logicalModel: string,
  runtime: Record<string, QaNodeRuntime>,
): Promise<QaNodeRuntime> {
  try {
    if (node.type === 'audio') {
      // TEXT_TO_SPEECH is served by omniweave's speech adapter; `prompt` carries the script.
      const result = await tts.run({
        id: `${node.id}-tts`,
        type: ProviderTaskType.TEXT_TO_SPEECH,
        model: node.config.tts_model ?? node.config.model ?? 'speech-02-hd',
        input: {
          prompt: node.config.script ?? '',
          providerOptions: { [speechProvider]: { voice: node.config.voice, speed: node.config.speed, pitch: node.config.pitch, volume: node.config.volume } },
        },
      })
      const url = result.output?.audio?.url
      return result.status === 'SUCCEEDED' && url
        ? { status: 'succeeded', outputUrl: url, outputs: { audio_url: url } }
        : { status: 'failed', error: result.error?.message ?? result.status }
    }

    const task = toProviderTask(node, logicalModel, runtime)
    if (!task) return { status: 'failed', error: `Node ${node.id} (${node.type}) is not a generation task` }

    // client.run = submit -> exponential-backoff polling -> terminal state, honouring both caps.
    const result = await media.run(task, { maxAttempts: 3, budgetPoints: 60, pollIntervalMs: 3000, timeoutMs: 10 * 60_000 })
    const url = result.output?.video?.url ?? result.output?.images?.[0]?.url ?? result.output?.audio?.url
    return result.status === 'SUCCEEDED' && url
      ? { status: 'succeeded', outputUrl: url }
      : { status: result.status === 'CANCELED' ? 'cancelled' : result.status === 'TIMED_OUT' ? 'timeout' : 'failed', error: result.error?.message ?? result.status }
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}
```

Details that make the hand-off correct:

- **Resolve Shotgraph's `{{nodeId.output_url}}` / `{{nodeId.audio_url}}` placeholders first.** Node configs point at upstream artifacts (for example `{{charcard-1.output_url}}` or `{{audio-shot-3.audio_url}}`). Substitute the artifact URLs your executor recorded in `runtime` before calling omniweave: its multipart upload adapters reject anything that is not an `http(s)` URL (data URLs and `mock://` links work only for local renderers).
- **Keep `@图片N` aligned with omniweave's ordered image list.** omniweave flattens `imageUrl` + `imageUrls` into one ordered list with `imageUrl` first (multipart video adapters upload them as `image_1…image_N`; chat-completions-style adapters emit `reference_image` parts in that order), while Shotgraph numbers `@图片N` over `config.image_urls` only and keeps the primary frame (`config.image_url`) outside that numbering. On `image-reference` nodes the sketch therefore puts the reference list at the front (`imageUrl = references[0]`, rest in `imageUrls`) so `@图片1` still lands on the first reference image; nodes without numbered tokens (video-inspired shots) keep the primary first frame in front. If you pin a binding that takes a separate first frame (see omniweave's route modes), pass the primary there instead. omniweave's adapter option `promptRefStyle` defaults to `'at-image'` (prompt untouched) and only rewrites `@图片N` to `图N` when you opt in per provider via `providerOptions`.
- **`client.run` vs `client.process`.** `run(task, options)` submits, polls with exponential backoff and returns a terminal `RunTaskResult` (`status`, `output`, `error`, `attempts`, `pollCount`) under `maxAttempts` / `budgetPoints` / `timeoutMs` caps; `process(task)` is the one-shot call for synchronous tasks when you do not need polling.
- **Compose stays yours.** omniweave's bundled adapters generate images, videos and speech; concatenating the final `compose` node (for example with ffmpeg) and writing `runtime['compose-final'].outputUrl` remains your executor's job.

Once the `image` / `video` / `audio` nodes have runtime evidence, re-run `verifyStoryboardWorkflow({ ...stored.payload, runtime })` — or drive `runQaReworkLoop` to re-execute only the nodes named in the report. The two packages never import each other, and using your own generation client instead of omniweave is a first-class option.

---

## How Shotgraph differs

| | **Shotgraph** | MoneyPrinterTurbo | Hyperframes | Toonflow | Raw model SDK / hand-rolled LangGraph |
| --- | --- | --- | --- | --- | --- |
| Form factor | Embeddable TypeScript **library** (+ offline demo) | Turnkey short-video **app** | Code-first **composition & rendering** framework | AI **short-drama production app / workspace** | You build everything |
| Primary problem | Orchestrating planning → graph → QA acceptance | Topic → stock-footage video with TTS & subtitles | Authoring frames/timelines in HTML/CSS and rendering them | End-to-end AI drama creation for end users | Whatever you code |
| Model strategy | **BYO-model** via four ports; zero vendor SDKs | Bundled providers & presets | Rendering/composition engine | Built-in generation pipeline | Your own |
| Orchestration | Three **LangGraph** state machines with cleanup on start failure | Pipeline scripts | Timeline/render graph | Application services | Custom |
| Quality gate | **Deterministic 5-rule verifier + bounded rework loop** | Basic checks | Visual preview / render checks | In-app review workflow | Usually a prompt |
| Works as a dependency | Yes — ESM + CJS + `.d.ts` | No | As a renderer | No | — |
| Good fit when… | You are building your own video product and need reliable orchestration & acceptance | You want a ready-made stock-footage generator | You want code-driven motion design / frame composition | You want an out-of-the-box drama studio | You only need a single model call |

*Project descriptions reflect their public positioning at the time of writing; they evolve. Shotgraph does not bundle or depend on any of them.* Hyperframes-style renderers or Toonflow-style apps can sit on either side of Shotgraph: an app can embed Shotgraph for orchestration, and a renderer can be called from your executor behind `MediaPort` / `WorkflowStorePort`.

---

## Embedding Shotgraph in an existing pipeline

Shotgraph ships three entry points. Pick the smallest one that does the job — they are plain package subpaths, so there is nothing to configure:

| Entry | Third-party runtime imports | Use it when |
| --- | --- | --- |
| [`shotgraph`](https://www.npmjs.com/package/shotgraph) | `@langchain/core`, `@langchain/langgraph`, `@langchain/langgraph-checkpoint`, `zod` | You want the planners, the three state machines and the runner. |
| `shotgraph/qa` | none — the built file imports nothing outside the package | You already have a materialized payload and only need the deterministic gate and the bounded rework loop: an independent QA worker, a CI step, a publish gate, a gateway. |
| `shotgraph/testing` | none (Node built-ins only: `fs/promises`, `path`) | Tests and prototypes: deterministic mock ports. |

`shotgraph/qa` exports `verifyStoryboardWorkflow`, `runQaReworkLoop`, `QA_RULES`, `DEFAULT_QA_OPTIONS`, `DEFAULT_QA_REWORK_MAX_ROUNDS`, `pickRuntimeOutputUrl` and `ShotgraphError` — the same bindings the root entry re-exports, so you can switch imports without changing behaviour.

```ts
// Only the gate: no runner, no LLM, no model catalog.
import { verifyStoryboardWorkflow } from 'shotgraph/qa'

const report = verifyStoryboardWorkflow(stored.payload) // static graph check
const withRuntime = verifyStoryboardWorkflow({ ...stored.payload, runtime }) // after your executor ran
if (!report.passed) process.exitCode = 1
```

### Runtime loading vs install size

Keep the two separate:

- **Install**: `npm install shotgraph` still installs `@langchain/*` and `zod` as regular dependencies. The subpath does not shrink `node_modules`, and this README does not claim it does.
- **Runtime**: the QA entry loads and bundles only its own code. Measured on this machine (Node 22.22.2, package installed from the packed tarball into an empty project, one cold `node` process per sample, `await import(entry)`, 8 runs each): `shotgraph/qa` 2.4–3.9 ms (median 2.6) vs `shotgraph` 481–553 ms (median 507); `require('shotgraph/qa')` leaves 0 `@langchain`/`zod` modules in `require.cache` while `require('shotgraph')` loads 456. Built output: `dist/qa.js` 9,373 B gzipped vs `dist/index.js` 61,887 B. The published `0.1.0` root (installed from the registry, same method) measured 469–583 ms, so the root entry is unchanged in load time and exports; nothing here makes the runner faster. The root bundle is ~1 KB gzipped larger than `0.1.0` because of the `character-reference-unresolved` QA rule already in this working tree, not because of the new subpath.

### Adding the gate to a pipeline you already have

The gate is a pure function over data, so it drops in wherever the payload already exists:

1. **After your executor writes node results** — collect a `Record<nodeId, QaNodeRuntime>` (`{ status, outputUrl }` per node) and call `verifyStoryboardWorkflow({ ...payload, runtime: evidence })`. Rules 1, 2 and the runtime half of rule 5 then run; without `runtime` they are reported as skipped warnings and the static rules still score the graph.
2. **As a release gate** — store `storedWorkflow.payload` next to the export, re-verify in CI on every build, and fail the job on `report.passed === false`. [`examples/qa-only.ts`](./examples/qa-only.ts) is a complete small version of this: `npx tsx examples/qa-only.ts tmp/demo` after `npm run demo`; exit code 0 = pass, 1 = a workflow failed the gate, 2 = no artifacts found. No extra dependencies. By default it verifies each stored workflow **statically** and never reads recorded attempt history, so a failed history file left by a rework loop cannot turn the gate red. Pass `--attempts` (`npx tsx examples/qa-only.ts tmp/demo --attempts`) to also evaluate rules 1, 2 and the runtime half of rule 5 against the sibling `<mode>.attempt.json`; a recorded failed node then fails the gate (exit 1), and an attempt file that exists but cannot be parsed is reported as `unreadable attempt evidence` instead of being skipped.
3. **As a rework loop around your own renderer** — pass `verify` and a `rework(candidate, report)` that re-executes only the nodes named in `report.issues`; `runQaReworkLoop` stops on the first pass and never exceeds `maxRounds`.

If you use the runner, nothing changes: `shotgraph` bundles the same QA functions, and the [Quickstart](#quickstart-30-seconds) already calls `verifyStoryboardWorkflow` from the root.

### Minimum host integration (without the runner)

`createShotgraphRunner` needs four small interfaces. Implement the methods your chosen mode actually calls (`MediaPort` frame extraction, for example, is only used by video-inspired and reference-fixed), and keep the rest as real implementations when you use those modes. This sketch is a shape, not a file in the repo:

```ts
import { createShotgraphRunner, materializeAiShortStoryboard, type ShotgraphPorts } from 'shotgraph'

const ports: ShotgraphPorts = {
  // Your chat endpoint. Return raw model text; Shotgraph extracts and validates the JSON.
  llm: { invokeStoryboardPlan: async (messages) => (await postJson('/v1/chat', { messages })).text },
  // Your catalog / pricing. `original` calls planStoryboardVideo; reference-fixed calls validateReferenceFixedModel.
  modelSelection: {
    planStoryboardVideo: async (input) => myModelRouter.plan(input),
    validateReferenceFixedModel: ({ modelId }) => { if (!myCatalog.has(modelId)) throw new Error(`unknown model ${modelId}`) },
  },
  // FFmpeg / ffprobe (or a transcoder service). Frames are only needed by video-inspired and reference-fixed.
  media: {
    probeSourceVideo: async (url) => myFfprobe(url),
    clipSegments: async (url, segments) => myFfmpegClipper(url, segments),
    extractDenseFrames: async (url, count) => myFrameExtractor(url, count),
    extractFrameAtTimestamps: async (url, timestamps) => myFrameExtractor(url, timestamps),
  },
  // Any persistence: a Map for a prototype, your database in production.
  workflow: {
    create: async (userId, payload) => myStore.insert(userId, payload),
    start: async (id, userId) => myQueue.enqueue(id, userId),
    delete: async (id) => myStore.remove(id),
    get: async (id) => myStore.find(id),
    list: async (filter) => myStore.query(filter),
  },
}

const runner = createShotgraphRunner(ports)
// Or, if you already produce shots/characters yourself, skip planning and materialize directly:
const materialized = materializeAiShortStoryboard({ project, beats, shots, characters })
// materialized → { beats, shots, nodes, edges }; wrap it in your WorkflowCreatePayload for QA / storage.
```

### When one of the comparison projects is the better choice

All of these are applications, editors or renderers rather than embeddable TypeScript libraries — that is the difference, not a quality judgement. Choose them when you want what they are:

- [**MoneyPrinterTurbo**](https://github.com/harry0703/MoneyPrinterTurbo) (Python app) — you want a ready-made topic → stock-footage video generator with TTS and subtitles, and a Python deployment. There is no npm package under that name (`moneyprinterturbo` is unclaimed on npm).
- [**Toonflow**](https://github.com/HBAI-Ltd/Toonflow-app) (TypeScript/Vue app) — you want an out-of-the-box short-drama / motion-comic studio with a canvas, agents and asset management for end users. There is no npm package under that name (`toonflow` is unclaimed on npm).
- [**Hyperframes**](https://github.com/heygen-com/hyperframes) ([npm `hyperframes`](https://www.npmjs.com/package/hyperframes)) — you want to author frames and timelines in HTML/CSS and render MP4, i.e. code-driven motion design. It is a renderer/editor; it can sit downstream of Shotgraph behind your `MediaPort` and renderer rather than replacing the planning and acceptance layer.

Reach for Shotgraph when the problem is the layer around generation: deciding what shots exist, materializing a consistent node graph, keeping character references aligned, and refusing to ship a graph that fails the hard checks — inside your own backend, with your own models.

---

## Repository layout

```
src/
  index.ts            public API (ESM/CJS + types)
  testing.ts          shotgraph/testing entry (mocks & defaults)
  qa/index.ts         shotgraph/qa entry (gate + rework loop, no LangGraph/zod at runtime)
  ports/              LlmPort · ModelSelectionPort · MediaPort · WorkflowStorePort + defaults.ts
  runner/             plan-graph · create-graph · reference-fixed-graph · facade
  short-drama/        original story planning, prompts (zh/en), draft building
  reference-video/    plot parser, segment planning
  reference-fixed/    fixed-template segmentation, prompts, draft building
  video-inspired/     frame sampling, character extraction, portrait extraction, new-story planning
  shared/             materializer, reference tokens, prompt options, zod schemas, helpers
  agent/              multi-agent orchestrator (LangGraph react agents) + prompt helpers
  qa/                 verifyStoryboardWorkflow · runQaReworkLoop · planWorkflowRerun · nodeFingerprint
  director/           planDirectorShoot · DirectorSession · buildDirectorRerun (review work orders + re-shoot decisions)
examples/
  demo.ts             offline 4-path demo (npm run demo)
  quickstart.ts       compile-checked 30-second quickstart
  qa-only.ts          shotgraph/qa CI gate over stored workflows (exit 0/1/2); static by default, --attempts gates recorded history
  replay-shot.ts      offline replay planner: reuse vs rerun for one stored workflow + attempt (exit 0/1/2)
  director-shoot.ts   offline 20-shot director demo: 8 work orders, resume without re-dispatch, glasses continuity re-shoot, zero reruns after the retake
scripts/
  demo.mjs            fast launcher: esbuild-bundles examples/demo.ts once, then runs it with Node
tests/                Vitest suites (unit, state machine, QA, qa entry, director, e2e demo)
docs/                 ports.md · adding-a-planning-mode.md · qa-verifiers.md · director-work-orders.md
```

More docs: [`docs/ports.md`](./docs/ports.md) · [`docs/adding-a-planning-mode.md`](./docs/adding-a-planning-mode.md) · [`docs/qa-verifiers.md`](./docs/qa-verifiers.md) · [`docs/director-work-orders.md`](./docs/director-work-orders.md) · [`CHANGELOG.md`](./CHANGELOG.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`SECURITY.md`](./SECURITY.md)

---

## Development

Requires **Node.js ≥ 20** and npm.

```bash
npm install
npm run typecheck   # tsc --noEmit (strict)
npm run lint        # ESLint flat config + typescript-eslint
npm test            # Vitest
npm run build       # tsup → dist/*.js, *.cjs, *.d.ts, *.d.cts (+ pre-bundles the demo)
npm run demo        # offline demo → tmp/demo/
```

## Status

`0.2.0` is the current source version (prepared locally; `0.1.0` is what is published on npm). The API surface is intentionally small: three graphs, one materializer, four ports, one QA verifier, one rework loop — available from the root entry and, for the QA part alone, from `shotgraph/qa`. Breaking changes will be documented in [`CHANGELOG.md`](./CHANGELOG.md) and follow semver.

## License

[MIT](./LICENSE) © Shotgraph contributors
