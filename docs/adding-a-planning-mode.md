# Adding a planning mode

Shotgraph's `plan` graph currently routes between three modes:

| Mode | Trigger | Planner module | Materialized graph |
| --- | --- | --- | --- |
| `original` | no `referenceVideoUrl` | `src/short-drama` (`planOriginalShortDrama`) | character cards + primary image → video nodes (`image-reference`) → compose |
| `reference_video` | `referenceVideoUrl` and intent ≠ `new_story_with_characters` | `src/reference-video` (`planReferenceVideoEditShortDrama`) | video nodes (`video-edit`, clipped source segments) → compose |
| `video_inspired` | `referenceVideoUrl` and `creationIntent === 'new_story_with_characters'` | `src/video-inspired` (`planVideoInspiredStory`) | scene `image` → `video` (+ `audio` for dialogue) → compose |

This guide walks through adding a fourth mode end-to-end. As a running example we add **`reference_remix`**: reuse a reference video's *rhythm summary* but plan an original storyboard that cites the source as style guidance (no source clips in the graph). Adapt the details to your own mode.

The planner contract is the same for every mode — return a `ShortDramaPlanDependencyResult`:

```ts
interface ShortDramaPlanDependencyResult {
  title: string
  summary: string
  characters: string[]
  scene?: string
  beats: string[]                    // length must equal shotPlan.length at create time
  tone?: string
  finalPrompt: string
  shotDuration: number
  targetDuration: number
  shotPlan: ShortDramaCreateShotInput[]
  referenceCast?: ShortDramaReferenceCharacter[]
  referenceAnalysis?: ShortDramaReferenceAnalysis
  keepRules?: string[]
  replaceIntent?: string
}
```

---

## 1. Extend the input and mode type

**`src/short-drama/types.ts`** — add the trigger(s) to `ShortDramaCreationIntent` if you want callers to select the mode explicitly (existing values: `'adapt_video' | 'new_story_with_characters'`), and add any mode-specific input fields to `ShortDramaPlanInput` / `ShortDramaCreateInput`:

```ts
export type ShortDramaCreationIntent = 'adapt_video' | 'new_story_with_characters' | 'remix_reference'

export interface ShortDramaPlanInput {
  // ...existing fields
  /** Optional style strength hint for reference_remix (0..1). */
  remixStrength?: number
}
```

Keep new fields optional so existing callers are unaffected.

---

## 2. Write the planner module

Create `src/reference-remix/index.ts` (plus `planner.ts`). It receives the plan input and only the dependencies it needs — usually a subset of `LlmPort` / `MediaPort` bound by the graph. Return a complete dependency result; throw on unrecoverable problems (the graph rejects), or degrade gracefully like the original planner does.

```ts
// src/reference-remix/planner.ts
import type { LlmMessage } from '../shared/base-types'
import type { ShortDramaPlanDependencyResult, ShortDramaPlanInput } from '../short-drama/types'
import { buildStoryReferenceCast } from '../short-drama/story-utils'

export interface PlanReferenceRemixDependencies {
  invokeStoryboardPlan: (messages: LlmMessage[]) => Promise<string>
  probeSourceVideo: (url: string) => Promise<{ durationMs: number; aspectRatio: string }>
}

export async function planReferenceRemixStory(
  input: ShortDramaPlanInput,
  dependencies: PlanReferenceRemixDependencies,
): Promise<ShortDramaPlanDependencyResult> {
  const referenceVideoUrl = input.referenceVideoUrl?.trim()
  if (!referenceVideoUrl) throw new Error('reference_remix requires referenceVideoUrl')

  const metadata = await dependencies.probeSourceVideo(referenceVideoUrl)
  const content = await dependencies.invokeStoryboardPlan(buildMessages(input, metadata))
  return parseRemixResponse(content, input)   // validate strictly; throw ShotgraphError on bad output
}
```

Rules of thumb:

- **Use the prompt options.** Thread `input.promptOptions` into every message builder so brand and locale stay consistent (see `buildSystemPrompt` / `buildMessages` in the existing modules). Keep both Chinese and English templates.
- **Stay deterministic where you can.** Anything that does not need a model (windowing, segment counts, fallbacks) should be pure functions exported for tests — like `buildReferenceFixedSegments` or `resolveShotDurationSeconds`.
- **Reuse the shared vocabulary.** `buildStoryReferenceCast`, `resolveCharacterIdsFromNames`, `buildRenderPrompt` and the `ShortDramaCreateShotInput` fields (`stage`, `summary`, `renderPrompt`, `emotion`, `durationSeconds`, `characterIds`, …) are understood by the create graph, the materializer and QA.
- Export the planner (and its prompt builder) from `src/reference-remix/index.ts`, then from `src/index.ts` (the domain modules are re-exported with `export * from './reference-remix/index'`).

---

## 3. Add a branch to the plan graph

**`src/runner/plan-graph.ts`**:

```ts
type PlanningMode = 'original' | 'reference_video' | 'video_inspired' | 'reference_remix'

// 1) add a node
.addNode('planReferenceRemix', async (state) => ({
  dependencyPlan: await planReferenceRemixStory(state.input, {
    invokeStoryboardPlan: llm.invokeStoryboardPlan,
    probeSourceVideo: async (url) => {
      const metadata = await ports.media.probeSourceVideo(url)
      return { durationMs: metadata.durationMs, aspectRatio: metadata.aspectRatio }
    },
  }),
}))

// 2) route to it
.addConditionalEdges('resolvePlanningMode', (state) => state.planningMode ?? 'planOriginalStory', {
  original: 'planOriginalStory',
  reference_video: 'planReferenceVideo',
  video_inspired: 'planVideoInspired',
  reference_remix: 'planReferenceRemix',
})
.addEdge('planReferenceRemix', 'selectStoryboardModels')

// 3) resolve the mode from input
function resolvePlanningMode(input: ShortDramaPlanInput): PlanningMode {
  const hasVideo = Boolean(input.referenceVideoUrl?.trim())
  if (!hasVideo) return 'original'
  if (input.creationIntent === 'new_story_with_characters') return 'video_inspired'
  if (input.creationIntent === 'remix_reference') return 'reference_remix'
  return 'reference_video'
}
```

Every branch must converge on `selectStoryboardModels → finalizePlan`, which merges the model selection fields into the plan. If your mode needs a different model-selection shape, extend `buildStoryboardModelSelectionInput` in `src/runner/shared.ts` (it already switches `forceTaskType` between `VIDEO_TO_VIDEO` and `IMAGE_TO_VIDEO`).

`planOriginalShortDrama` is the only planner that catches LLM errors and falls back. Decide deliberately for your mode: reference-video parsing fails loudly (`PLOT_PARSE_FAILED`), reference-fixed prompt polishing falls back to templates. Document the choice.

---

## 4. Teach the create graph and materializer about it

`createAndStart` runs `buildCreateGraph`, which is mostly mode-agnostic:

1. `validatePlan` → `assertPlanConsistency(input, resolveExpectedShotCount(input))` (`src/short-drama/helpers.ts`).
   - `resolveExpectedShotCount` returns `input.shotPlan.length` for `new_story_with_characters` and for any input with `referenceVideoUrl`; otherwise 4 / 6 from `targetDuration`.
   - With `referenceVideoUrl` present, `assertPlanConsistency` only checks shot count, beat count and that every shot has a duration ≥ 1 s. Original stories additionally require `shotDuration === max(5, ceil(targetDuration / shotCount))`.
2. `prepareCreateShotPlan` → only does work when `referenceVideoUrl` is set: it requires every shot to carry `referenceSegment` and a non-empty `editInstruction`, and calls `MediaPort.clipSegments` when any segment lacks `clipUrl`.
   - If your mode uses a reference video but should **not** require segments/instructions, either keep them populated in your planner or narrow this branch by intent.
3. `selectStoryboardModels` → `ModelSelectionPort.planStoryboardVideo`.
4. `buildDraft` → `buildWorkflowDraftFromPreparedPlan` (`src/short-drama/draft.ts`) builds project / beats / shots / characters:
   - `workflowMode` is `'ai_short_video_inspired'` for `new_story_with_characters`, otherwise `'ai_short'`. Add a new `workflowMode` to `StoryboardProject['workflowMode']` if your graph needs a distinct shape.
   - `buildWorkflowShots` resolves each shot's `duration` via `resolveShotDurationSeconds` (`durationSeconds` → `referenceSegment` length → `input.shotDuration`), `characterIds` via `resolveShotCharacterIds`, and copies `preferredVideoModel` from `shotModelPlan[i]`.
5. `materializeWorkflow` → `materializeAiShortStoryboard` (`src/shared/materialize.ts`) picks a graph builder:

```ts
export function materializeAiShortStoryboard(input: MaterializeStoryboardInput): MaterializedStoryboard {
  if (input.project.workflowMode === 'ai_short_reference_fixed') return buildReferenceGraph(input, 'strict')
  if (input.project.workflowMode === 'ai_short_video_inspired') return buildVideoInspiredGraph(input)
  if (input.project.referenceVideoUrl?.trim()) return buildReferenceGraph(input, 'strict')
  return buildGeneratedGraph(input)
}
```

For `reference_remix` (no source clips in the graph) we want the generated character-card graph, so the project must **not** carry `referenceVideoUrl` into the materializer. Two options:

- Add a dedicated `workflowMode: 'ai_short_reference_remix'` and a `buildReferenceRemixGraph` branch; or
- Reuse `buildGeneratedGraph` by clearing `project.referenceVideoUrl` in `buildWorkflowProject` for this intent (as `video_inspired` already does) and adding your guidance text to `storyOutline` / node prompts.

If you add a new `workflowMode`, update:

- `StoryboardProject['workflowMode']` in `src/shared/workflow-types.ts`
- `storyboardProjectSchema.workflowMode` in `src/shared/schemas.ts`
- `materializeAiShortStoryboard`
- QA rule 3's `shot-duration-unexpected` exclusion list in `src/qa/verify.ts` if the mode uses non-standard per-shot durations.

When you build video prompts with `buildVideoNodePrompt` / `buildCharacterReferenceText` / `rewritePromptRefs`, remember the contract from [Character consistency](../README.md#character-consistency--the-reference-image-budget): numbered `@图片N` tokens must match `config.image_urls` 1:1. The generated graph derives both from `shot.characterIds`; keep it that way and QA rule 4 will pass.

---

## 5. Give the offline tooling a story

- **`src/ports/defaults.ts` → `MockLlmPort`**: `buildMockResponse` routes by markers in the system prompt. Add a marker check for your new prompt (before the generic storyboard-plan fallback) and a deterministic `buildMockYourMode(...)` response so `npm run demo` and unit tests work offline. Keep responses schema-valid: 3–12 continuous segments, non-empty character lists, every referenced character id declared.
- **`examples/demo.ts`**: add a `runReferenceRemixPath(...)` that calls `runner.plan(...)` + `runner.createAndStart(...)`, returns `finishPath('reference_remix', plan, started, store, media)` and include it in `modes`. The HTML preview, topology SVG, schema validation and QA panels pick it up automatically (extend `DemoMode` / `DEMO_MODE_LABELS`).
- **`examples/quickstart.ts`** does not need changes.

---

## 6. Tests to add

Mirror the existing suites:

| File | What to cover |
| --- | --- |
| `tests/plan-graph.test.ts` | Mode resolution (each trigger, precedence, blank reference URL), LLM call shape (messages / content parts), happy-path result fields, failure semantics (reject vs fallback), model-selection input (`forceTaskType`, `duration`, `shots`). |
| `tests/create-graph.test.ts` | Materialized node ids, edges, `image_urls` / `@图片N` alignment, `workflowMode`, compose inputs; validation errors; `cleanupDraft` on `start` failure (already covered generically, add a mode-specific happy path). |
| `tests/qa-verifier.test.ts` or `tests/e2e-demo.test.ts` | `verifyStoryboardWorkflow({ ...payload, runtime })` passes with score 100 on your mode's materialized graph, and your mode-specific pitfalls produce the expected issue codes. |
| `tests/prompts.test.ts` | Both locales and a custom brand contain no legacy brand, and the JSON schema hints are present. |
| `tests/e2e-demo.test.ts` | Update node / edge / shot counts and mode lists; assert artifacts and HTML include the new mode. |

Run the full gate before opening a PR:

```bash
npm run typecheck && npm run lint && npm test && npm run build && npm run demo
```

---

## 7. Documentation checklist

- Add a row to the four-mode table in `README.md` and `README.zh-CN.md` (trigger, inputs, LLM calls, media usage, graph shape, `workflowMode`).
- Mention the new mode in the plan-graph section of `docs/ports.md` if it changes what the LLM or media ports receive.
- Note any new QA-relevant invariant in `docs/qa-verifiers.md`.
- Add a `CHANGELOG.md` entry under “Unreleased”.
