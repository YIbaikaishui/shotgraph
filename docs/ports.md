# Ports

Shotgraph never talks to a model provider, a renderer or a database directly. Everything external goes through four interfaces exported from the package root:

```ts
import type {
  LlmPort,
  ModelSelectionPort,
  MediaPort,
  WorkflowStorePort,
  ShotgraphPorts,
} from 'shotgraph'
```

`createShotgraphRunner(ports)` takes a `ShotgraphPorts` object with exactly these keys: `llm`, `modelSelection`, `media`, `workflow`. The same object is accepted by the individual graph builders (`buildPlanGraph`, `buildCreateGraph`, `buildReferenceFixedGraph`).

Zero-dependency implementations of all four live in `shotgraph/testing` (`createMockPorts()`, `MockLlmPort`, `MockMediaPort`, `InMemoryWorkflowStore`, `createDefaultModelSelector`, `JsonFileExporter`). Use them in tests and prototypes, or as a reference when writing real adapters.

---

## `LlmPort`

```ts
interface LlmPort {
  invokeStoryboardPlan: (messages: LlmMessage[]) => Promise<string>
  invokePlotParse?: (messages: LlmMessage[]) => Promise<string>
}
```

| Method | Used by | Expected return |
| --- | --- | --- |
| `invokeStoryboardPlan` | Original story planning, character extraction, new-story planning (video-inspired), reference-fixed segment prompt polishing | Raw model text containing a JSON object. Shotgraph extracts and validates the JSON itself. |
| `invokePlotParse` (optional) | Reference-video plot parsing (one call per `plan()` in `reference_video` mode) | Raw model text containing the plot JSON. When omitted, Shotgraph falls back to `invokeStoryboardPlan` (so a single multimodal model can serve both). |

Messages are plain data — no LangChain message classes cross the port:

```ts
type LlmMessage = {
  role: 'system' | 'user'
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
        | { type: 'video_url'; video_url: { url: string } }
      >
}
```

What the port receives per call:

| Call site | System / user highlights | Content parts |
| --- | --- | --- |
| Original storyboard plan | Branded director prompt with the requested shot count; user story, duration, aspect ratio | text |
| Character extraction (video-inspired) | "video character extraction assistant"; JSON schema with `bestFrameIndices` | 1 text part + **15 `image_url` parts** (dense frames from `MediaPort.extractDenseFrames`) |
| New story (video-inspired) | "short-drama writing assistant"; character profiles + new story request | text |
| Plot parse (`invokePlotParse`) | "reference-video plot analysis and video-edit planning assistant"; exact window boundaries, segment rules and JSON schema | 1 text part + **1 `video_url` part** |
| Reference-fixed segment prompts | "prompt planner for reference-fixed edits"; segment table (`startMs`/`endMs`/duration) | text |

`MockLlmPort` records every call in `llm.calls: LlmMessage[][]` and routes deterministically by inspecting the system prompt / content parts:

```ts
import { MockLlmPort } from 'shotgraph/testing'

const llm = new MockLlmPort()
const answer = await llm.invokeStoryboardPlan(messages)  // schema-valid JSON

// Override or fail specific calls:
const failing = new MockLlmPort({
  respond: (_messages, callIndex) => {
    if (callIndex === 0) throw new Error('provider unavailable')
    return undefined // fall back to the built-in router
  },
})
```

### Error semantics

- **Original storyboard planning** catches *any* error thrown by `invokeStoryboardPlan` (and any unparseable JSON) and falls back to a deterministic plan — `plan()` never rejects because the LLM failed. It logs a warning via `console.warn`.
- **Plot parsing** is strict: a throwing `invokePlotParse` propagates; invalid JSON, unknown characters, fewer than 3 or more than 12 segments, gaps, overlaps, segments outside the window or segments shorter than 1 s raise `PlotParserError` with `code: 'PLOT_PARSE_FAILED'`.
- **Video-inspired** planning does not swallow errors: a failing extraction or new-story call rejects `plan()`.
- **Reference-fixed** prompt polishing degrades gracefully: a thrown error, invalid JSON, or a wrong number of `prompts` falls back to deterministic template prompts for every segment.

If you need transport-level retries, implement them inside your port.

### Prompt options

Prompt builders honour `PromptOptions = { brandName?: string; locale?: 'zh' | 'en'; titlePrefix?: string }`. Pass `promptOptions` on planning/create inputs (`ShortDramaPlanInput`, `ShortDramaCreateInput`, `PrepareReferenceFixedInput`, `PlotParserInput`) or to the exported builders directly. Brand names are sanitized to a single line; blank values fall back to `Shotgraph`.

Prompt builders exported from the package root:

```
buildSystemPrompt · buildUserPrompt · buildRenderPrompt
buildPlotParserMessages · buildCharacterExtractionMessages · buildNewStoryMessages
buildReferenceFixedSegmentPrompts
buildSupervisorRole · buildSubAgentRoles · buildBuiltinAgentRoles
buildSupervisorPrompt / En · buildStoryPlannerPrompt / En · buildArtDesignerPrompt / En
buildSoundDesignerPrompt / En · buildEditorPrompt / En
```

---

## `ModelSelectionPort`

```ts
interface ModelSelectionPort {
  planStoryboardVideo: (input: ShortDramaStoryboardModelSelectionInput) => Promise<StoryboardVideoPlanResult>
  validateReferenceFixedModel: (input: { modelId: string; preferredVideoResolution?: string }) => void | Promise<void>
}
```

### `planStoryboardVideo(input)`

Called in two places:

1. At the end of the **plan** graph (`selectStoryboardModels` → `finalizePlan`) to annotate the plan with pricing.
2. Inside the **create** graph (`selectStoryboardModels`) to assign a model per shot (`shotModelPlan`) before building the draft.

Input fields:

| Field | Meaning |
| --- | --- |
| `userId` | Owner, for account-aware pricing / balance. |
| `templateMode` | `'character_showcase'` for character showcase templates, otherwise undefined. |
| `aspectRatio` | Requested aspect ratio. |
| `duration` | Per-shot duration in seconds (not the total). |
| `resolution` | `preferredVideoResolution` when provided. |
| `imageUrls` | `[referenceImageUrl]` when a primary image exists. |
| `selectedModel` | Explicit model chosen by the caller, if any. |
| `forceTaskType` | `'VIDEO_TO_VIDEO'` when a reference video drives the plan, otherwise `'IMAGE_TO_VIDEO'`. |
| `hasPrimaryImage` | `false` when a reference video replaces the primary image. |
| `sourceVideoUrl` | Reference video URL for `VIDEO_TO_VIDEO`, else undefined. |
| `shots` | `{ stage, prompt }[]` — one entry per planned shot. |

Expected result (`StoryboardVideoPlanResult`):

```ts
{
  taskType: 'TEXT_TO_VIDEO' | 'IMAGE_TO_VIDEO' | 'VIDEO_TO_VIDEO'
  selectedModel: { value: string; label: string; cost: number }
  estimatedCost: number
  perShotEstimatedCost: number
  reason: string
  alternatives: Array<{ value: string; label: string; cost: number }>
  balance: number
  hasEnoughBalance: boolean
  shotModelPlan: Array<{
    stage: string
    selectedModel: { value: string; label: string; cost: number }
    estimatedCost: number
    reason: string
    strategy: 'default' | 'hero' | 'transition'
  }>
}
```

`shotModelPlan[i].selectedModel.value` becomes `shot.preferredVideoModel` and ends up as each video node's `config.model`.

**Default implementation** (`createDefaultModelSelector`):

- Catalog defaults to `mock-video-standard` (cost 6) and `mock-video-pro` (cost 12); override with `catalog`.
- Uses `input.selectedModel` when it matches the catalog, otherwise `defaultModel` / the first entry.
- Strategy: first shot `default`, middle shots `transition`, final shot `hero` (upgraded to the most expensive catalog entry that costs more than the selected one, if any).
- Per-shot cost = `model.cost × duration / 5`, rounded to 2 decimals.
- `balance` defaults to 1000; `hasEnoughBalance = balance >= estimatedCost`.

### `validateReferenceFixedModel(input)`

Called first in the reference-fixed graph, before probing the source video. Throw to abort the graph (typical codes: `INVALID_MODEL` for an empty model id, `INVALID_RESOLUTION` for an unsupported resolution). The default selector requires a non-empty model id and accepts resolutions matching `/^\d{3,4}p$/i` (or `allowedResolutions` when configured).

---

## `MediaPort`

```ts
interface MediaPort {
  probeSourceVideo: (url: string) => Promise<VideoProbeResult>
  clipSegments: (url: string, segments: MediaSegmentInput[]) => Promise<MediaSegmentOutput[]>
  extractDenseFrames: (url: string, frameCount: number) => Promise<string[]>
  extractFrameAtTimestamps: (url: string, timestampsMs: number[]) => Promise<string[]>
  portraitExtractionConcurrency?: number
}
```

```ts
interface VideoProbeResult {
  durationMs: number
  width?: number
  height?: number
  aspectRatio: string   // e.g. '9:16'
}

type MediaSegmentInput = ShortDramaReferenceSegment | ReferenceFixedSegment
// { sourceVideoUrl, startMs, endMs, reason? }  (+ durationSeconds on reference-fixed segments)

type MediaSegmentOutput = ShortDramaReferenceSegment & {
  clipUrl?: string
  durationSeconds?: number
}
```

| Method | Called by | Contract |
| --- | --- | --- |
| `probeSourceVideo(url)` | `reference_video` plan, `video_inspired` plan, reference-fixed graph | Return the source duration (`durationMs > 0`) and aspect ratio. Used to resolve/validate the edit window. |
| `clipSegments(url, segments)` | `reference_video` plan (once), create graph (only when a segment has no `clipUrl`), reference-fixed graph | Return one output per input segment, in order, with `clipUrl` set. `reference_video` planning uses `clipUrl` as the video node's `sourceVideoUrl`. |
| `extractDenseFrames(url, frameCount)` | `video_inspired` plan with `DENSE_FRAME_COUNT = 15` | Return `frameCount` frame URLs (public URLs or data URLs) passed to the character-extraction LLM as `image_url` parts. |
| `extractFrameAtTimestamps(url, timestampsMs)` | `video_inspired` plan for character portraits | Return one image URL per timestamp, in order. Each character requests its `bestFrameIndices` mapped into video time (first `(index + 1) / (frameCount + 1)` of the duration), sorted, capped at 2 frames. |
| `portraitExtractionConcurrency` | `video_inspired` plan | Optional bound (default 3) on concurrent `extractFrameAtTimestamps` calls — characters are processed with that concurrency. |

Extracted portrait URLs are stored on `referenceCast[].portraitUrls`. For the video-inspired graph they are attached to the scene `image` nodes (`config.image_urls`, capped at `MAX_SHOT_CHARACTER_REFERENCES = 2` per shot).

### `MockMediaPort`

Deterministic and offline:

- `probeSourceVideo('mock://video/demo?durationMs=14000&width=1920&height=1080')` reads optional `durationMs`, `width`, `height`, `aspectRatio` hints from `mock://` URLs. Width + height without `aspectRatio` is reduced to a ratio (e.g. `16:9`). Any other URL or invalid hints return the configured defaults (24 000 ms, 1080 × 1920, `9:16`).
- `clipSegments` returns `mock://clips/<fnv1a(url)>/<startMs>-<endMs>.mp4` and fills `durationSeconds = max(1, round((end - start) / 1000))`. Empty URL → `ShotgraphError('INVALID_MEDIA_URL')`.
- `extractDenseFrames` / `extractFrameAtTimestamps` return lightweight inline SVG data URLs (`data:image/svg+xml;charset=utf-8,...`, roughly 0.6–0.9 KB each) — no filesystem, no ffmpeg, no network.

---

## `WorkflowStorePort`

```ts
interface WorkflowStorePort {
  create: (userId: string, payload: WorkflowCreatePayload) => Promise<WorkflowCreateResult>   // { id, title }
  start: (workflowId: string, userId: string) => Promise<StartedWorkflowSummary>
  delete: (workflowId: string, userId: string) => Promise<void>
  get: (workflowId: string) => Promise<StoredWorkflow | undefined>
  list: (filter?: WorkflowListFilter) => Promise<StoredWorkflow[]>
}
```

`create` / `start` / `delete` are the only methods the state machines call; `get` / `list` complete the contract so hosts, QA tooling and the demo can read persisted graphs back.

```ts
interface StoredWorkflow {
  id: string
  userId: string
  title: string
  description?: string
  status: 'draft' | 'running' | 'completed' | 'failed' | 'cancelled'
  payload: WorkflowCreatePayload     // nodes, edges, characters, project, beats, shots
  summary?: StartedWorkflowSummary   // last start() result
  createdAt: string
  updatedAt: string
  startedAt?: string
}

interface StartedWorkflowSummary {
  id: string
  title: string
  status: string | null
  runStatus?: string | null
}
```

### Lifecycle and `cleanupDraft`

1. `create(userId, payload)` persists the materialized graph in `draft`.
2. `start(workflowId, userId)` enqueues execution and returns the started summary.
3. If `start` throws, the graph routes to `cleanupDraft`, which calls `delete(workflowId, userId)` and then rethrows the **original** start error. A failure inside `delete` is swallowed so it can never mask the start error.
4. On success `createAndStart` returns the `start` summary; nothing is deleted.

Ownership is enforced by the store: an unknown id should reject (`ShotgraphError('WORKFLOW_NOT_FOUND')`), and a mismatched `userId` should reject (`ShotgraphError('WORKFLOW_FORBIDDEN')`). The built-in `InMemoryWorkflowStore` does both.

### `InMemoryWorkflowStore`

- Sequential ids `wf-0001`, `wf-0002`, … (`idPrefix` configurable).
- `create` validates a non-empty user id and a payload with `title`, `nodes[]`, `edges[]`, stores a deep clone (`structuredClone`), and returns `{ id, title }`.
- `start` moves the workflow to `running`, records `startedAt` and `summary` (`status: 'running'`, `runStatus: 'queued'` by default, both configurable via `startedStatus` / `startedRunStatus`). Starting an already-running workflow rejects with `WORKFLOW_ALREADY_RUNNING`.
- `get` / `list` return deep clones; `list({ userId?, status? })` filters in insertion order.
- `clock` is injectable for deterministic timestamps.

### `JsonFileExporter`

```ts
import { JsonFileExporter, createJsonFileExporter } from 'shotgraph/testing'

const exporter = createJsonFileExporter('tmp/demo')
await exporter.exportJson('report.json', report)          // → tmp/demo/report.json
await exporter.exportWorkflow(storedWorkflow)              // → tmp/demo/<id>.workflow.json
await exporter.exportWorkflows(workflows)
```

File names are reduced to a safe basename (path separators stripped, unsafe characters replaced with `-`, `.json` appended when missing), so exports can never escape `outputDir`. An empty/safe-character-free name throws `INVALID_EXPORT_FILE_NAME`.

---

## Writing real adapters

### LLM adapter

```ts
import type { LlmMessage, LlmPort } from 'shotgraph'

export function createOpenAiCompatibleLlm(call: (messages: LlmMessage[]) => Promise<string>): LlmPort {
  return {
    invokeStoryboardPlan: (messages) => call(messages),
    invokePlotParse: (messages) => call(messages), // same model if it accepts video_url parts; omit otherwise
  }
}
```

Map `LlmMessage.content` parts to your provider's content blocks (`text`, `image_url`, `video_url`). Keep the returned string as-is — Shotgraph parses the first JSON object found in it.

### Media adapter with ffmpeg

- `probeSourceVideo`: `ffprobe -show_format -show_streams` → duration, width, height, aspect ratio.
- `clipSegments`: cut each segment (`-ss <startMs/1000> -to <endMs/1000> -c copy` or re-encode), upload, return `clipUrl`.
- `extractDenseFrames`: sample N evenly spaced frames, return object URLs.
- `extractFrameAtTimestamps`: one frame per millisecond timestamp.
- Set `portraitExtractionConcurrency` to the number of parallel ffmpeg jobs you can afford.

`MediaPort` is about **source media processing** — probing, cutting and sampling frames. It is not a generation port: generation happens after materialization, in your executor (see [Executing generation nodes](#executing-generation-nodes-optional-omniweave)). [`omniweave`](https://github.com/YIbaikaishui/omniweave) does not provide probing, clipping or frame sampling, so it is not a `MediaPort` implementation.

### Executing generation nodes (optional: omniweave)

The runner returns a materialized `WorkflowCreatePayload`. Walking `payload.nodes` and producing the actual media is your executor's job:

| Node type | Typical executor |
| --- | --- |
| `image` | Your image model (character cards, primary frame, scene stills) |
| `video` | Your video model — `text-to-video` / `image-to-video` / `image-reference` / `video-edit` according to `config.mode`; pass `config.image_url` and `config.image_urls` in order |
| `audio` | Your TTS service; `config.script` is the text to speak |
| `compose` | Your renderer (e.g. ffmpeg concat of `config.inputNodeIds` in order) |
| `text` | No execution |

[`omniweave`](https://github.com/YIbaikaishui/omniweave) is a provider-agnostic **media generation orchestration SDK** that can back the `image` / `video` / `audio` rows: `createClient({ catalog, plugins })` (or `builtins` to narrow the bundled set), one task contract per media type, declarative fallback chains, `client.run()` submit → poll → cancel with `maxAttempts` / `budgetPoints` caps, and usage events. It generates media only — composing the final cut stays in your renderer.

Wiring notes:

- Resolve Shotgraph's `{{nodeId.output_url}}` / `{{nodeId.audio_url}}` placeholders to real artifact URLs from `runtime` before calling any generation client.
- omniweave merges `input.imageUrl` and `input.imageUrls` into one ordered list (`imageUrl` first, then `imageUrls`; multipart video adapters upload them as `image_1..image_N`, chat-completions-style adapters emit `reference_image` parts in that order). Shotgraph numbers `@图片N` over `config.image_urls` only, leaving `config.image_url` outside the numbering, so on `image-reference` nodes put the reference list first (`imageUrl = image_urls[0]`, rest in `imageUrls`) when the prompt contains numbered tokens.
- omniweave adapter option `promptRefStyle` defaults to `'at-image'` (prompt untouched) and only rewrites `@图片N` → `图N` when you opt in per provider (`providerOptions.<adapter>.promptRefStyle`), so tokens stay aligned by default. Speech has no catalog route: run `TEXT_TO_SPEECH` in direct-provider mode (`createClient({ defaultProvider })`).
- Map `RunTaskResult` (`status: 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'TIMED_OUT'`) to `QaNodeRuntime.status` (`succeeded` / `failed` / `cancelled` / `timeout`) and put the media URL into `outputUrl` (audio: also `outputs.audio_url`).

A complete, type-checked executor sketch that translates every generation node into an omniweave task lives in the [README](../README.md#optional-running-generation-with-omniweave). Using your own generation client instead is equally supported; omniweave is never imported by Shotgraph.

### Workflow store adapter

Map `create/start/delete/get/list` onto your tables. Keep `payload` as JSON (it is validated by `workflowCreatePayloadSchema` from `shotgraph`), and translate your queue's start failure into a rejected promise so `cleanupDraft` can run.

### Model selection adapter

Return the same shape as `StoryboardVideoPlanResult`. If your catalog is dynamic, resolve `input.selectedModel` against your live pricing and reject unknown ids, or fall back to a default route. Return `strategy: 'hero'` for upgraded shots so persisted plans stay explainable.

### Checklist

- [ ] `plan()` works with no optional fields (original path) and with a reference video + window.
- [ ] Throwing from `invokeStoryboardPlan` still yields a fallback plan on the original path.
- [ ] `validateReferenceFixedModel` rejects empty model ids / unsupported resolutions before any media work.
- [ ] `clipSegments` preserves input order and always sets `clipUrl`.
- [ ] `workflow.start` failure results in a `delete` call for the created workflow id.
- [ ] Runtime results written by your executor conform to `QaNodeRuntime` (`status: 'succeeded'`, accessible `outputUrl`).
- [ ] `verifyStoryboardWorkflow({ ...stored.payload, runtime })` passes (or you feed failing reports into `runQaReworkLoop`).
- [ ] Every `image` / `video` / `audio` node produces runtime evidence (`status: 'succeeded'` + artifact URL), and the `compose` node concatenates its inputs in `config.inputNodeIds` order.
- [ ] `{{nodeId.output_url}}` / `{{nodeId.audio_url}}` placeholders are resolved before handing prompts and reference images to a generation provider.
