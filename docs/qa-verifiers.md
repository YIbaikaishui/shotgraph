# QA verifiers & bounded rework loop

Exported from the package root, these helpers turn the five QA hard metrics that traditionally live inside an "editor" prompt into deterministic TypeScript:

```ts
import {
  verifyStoryboardWorkflow,
  runQaReworkLoop,
  QA_RULES,
  DEFAULT_QA_OPTIONS,
  DEFAULT_QA_REWORK_MAX_ROUNDS,
  type QaReport,
  type QaIssue,
  type QaWorkflowSnapshot,
  type QaOptions,
} from 'shotgraph'
```

`verifyStoryboardWorkflow` is a **pure, synchronous function**: no network, no filesystem, no clock. Given the same snapshot it always returns the same report.

---

## Input: `QaWorkflowSnapshot`

A materialized `WorkflowCreatePayload` (what `WorkflowStorePort.create` received, or `storedWorkflow.payload`) is directly assignable. Attach execution evidence to enable rules 1, 2 and the runtime half of rule 5:

```ts
interface QaWorkflowSnapshot {
  title?: string
  description?: string
  project?: StoryboardProject
  beats?: StoryboardBeat[]
  shots?: StoryboardShot[]
  characters?: WorkflowCharacter[]
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  /** Per-node execution evidence written back by your executor. */
  runtime?: Record<string, QaNodeRuntime>
  /** Optional flat task list, when your queue tracks tasks separately. */
  tasks?: QaTaskRecord[]
}

interface QaNodeRuntime {
  status?: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timeout'
  /** Primary artifact URL: video clip, image, audio or final export. */
  outputUrl?: string
  /** Named artifact fields; the first non-empty of output_url, video_url, audio_url, image_url, url is used. */
  outputs?: Record<string, string | undefined>
  error?: string
  taskId?: string
}

interface QaTaskRecord {
  id: string
  nodeId?: string
  status?: string        // must be exactly 'succeeded'
  error?: string
}
```

Typical call:

```ts
const report = verifyStoryboardWorkflow({ ...stored.payload, runtime, tasks })
```

Calling it with only `stored.payload` (no `runtime`) runs **static mode**: rules 3, 4 and the structural half of rule 5 are evaluated; rules 1 and 2 are marked `skipped` and each emits one `execution-evidence-missing` warning. A structurally perfect graph therefore scores **90** in static mode until runtime evidence is attached.

Invalid input (missing `nodes` / `edges` arrays) throws `ShotgraphError` with `code: 'INVALID_QA_TARGET'`.

---

## Output: `QaReport`

```ts
interface QaReport {
  passed: boolean              // true when there are zero error-severity issues
  score: number                // 0–100
  issues: QaIssue[]            // every issue, grouped in rule order
  rules: QaRuleResult[]        // always 5 entries, in QA_RULES order
  stats: {
    nodes: number
    videoNodes: number
    imageNodes: number
    audioNodes: number
    composeNodes: number
    errors: number
    warnings: number
  }
}

interface QaIssue {
  ruleId: QaRuleId             // 'video-outputs' | 'execution-status' | 'shot-parameters' | 'character-references' | 'compose-graph'
  severity: 'error' | 'warning'
  code: string                 // stable machine-readable issue code (tables below)
  message: string              // human-readable explanation, names the node / shot
  suggestion: string           // what to do about it
  nodeId?: string              // present when the issue belongs to a node
  shotId?: string              // present when the issue belongs to a shot
}

interface QaRuleResult {
  ruleId: QaRuleId
  title: string
  passed: boolean              // errors === 0
  skipped: boolean             // true only for rules 1 / 2 in static mode
  errors: number
  warnings: number
  issues: QaIssue[]            // the issues of this rule
}
```

**Scoring:** `score = clamp(0, 100, 100 − errorPenalty × errors − warningPenalty × warnings)` with `errorPenalty = 20` and `warningPenalty = 5` by default (rounded to 2 decimals). Warnings never flip `passed`; they do lower the score.

Example: one video node without an output in an otherwise clean workflow produces `video-output-missing` (rule 1) and `compose-input-not-ready` (rule 5) → 2 errors → `passed: false`, `score: 60`.

---

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `minPromptLength` | `12` | Minimum trimmed prompt length for `video` and `image` nodes. |
| `maxPromptLength` | `4000` | Maximum prompt length for `video` and `image` nodes. |
| `minShotDurationSeconds` | `1` | Lower bound for video node / shot durations. |
| `maxShotDurationSeconds` | `15` | Upper bound for video node / shot durations. |
| `allowedAspectRatios` | `['16:9','9:16','1:1','4:3','3:4','21:9']` | Allowed project and video-node aspect ratios. |
| `maxCharacterReferences` | `2` | Character cards injected per shot (`MAX_SHOT_CHARACTER_REFERENCES`). Extra bound characters produce a `character-budget-exceeded` warning. |
| `requireCompose` | `videoNodes > 1` | Force compose validation on or off. |
| `validateOutputUrl` | scheme / `data:` / absolute path, no `{{…}}` | `(url, node) => boolean` custom accessibility check. |
| `errorPenalty` | `20` | Score deducted per error. |
| `warningPenalty` | `5` | Score deducted per warning. |

---

## Rule 1 — `video-outputs`

*Every video node has a valid, accessible output.*

- If the workflow has **no** video nodes → error `video-node-missing`.
- Without `runtime` → warning `execution-evidence-missing`, rule `skipped: true` (unless there are no video nodes).
- With `runtime`, for every `type: 'video'` node:
  - no entry in `runtime` → error `video-output-missing` (“no runtime record … no confirmed output”);
  - entry exists but no non-empty output URL → error `video-output-missing`;
  - output URL fails validation → error `video-output-invalid`.

Output URL resolution order: `runtime[id].outputUrl`, `outputs.output_url`, `outputs.video_url`, `outputs.audio_url`, `outputs.image_url`, `outputs.url`. Default validation rejects empty strings, unresolved `{{…}}` template placeholders, and anything that is not `scheme://…`, `data:…` or an absolute `/…` path. Pass `validateOutputUrl` to plug in real accessibility rules (e.g. an allow-list of your CDN host).

---

## Rule 2 — `execution-status`

*All tasks and executable nodes succeeded.*

- Without `runtime` → warning `execution-evidence-missing`, rule `skipped: true`.
- With `runtime`, for every **executable** node (`image`, `video`, `audio`, `compose` — `text` nodes are static and ignored):
  - missing runtime entry → error `runtime-status-missing`;
  - `status !== 'succeeded'` (including an absent status → “unknown”) → error `runtime-status-failed`; `entry.error` is appended to the message.
- Runtime keys that do not match any node id → warning `runtime-unknown-node` (never blocks).
- When `tasks` is provided:
  - `status !== 'succeeded'` (or missing) → error `task-not-succeeded` (`nodeId` = `task.nodeId` when present);
  - `task.nodeId` not found in the graph → error `task-unknown-node`.

---

## Rule 3 — `shot-parameters`

*Aspect ratio, shot duration and prompt quality are within bounds.*

Project level:

| Code | Severity | Condition |
| --- | --- | --- |
| `project-aspect-ratio-invalid` | error | `project.aspectRatio` not in `allowedAspectRatios`. |
| `project-missing` | warning | No `project` block while video nodes exist (checks fall back to node config only). |

Per node:

| Code | Severity | Condition |
| --- | --- | --- |
| `prompt-empty` | error | `video` / `image` node prompt is empty after trim. |
| `prompt-too-short` | error | Prompt length `< minPromptLength`. |
| `prompt-too-long` | error | Prompt length `> maxPromptLength`. |
| `audio-script-empty` | error | `audio` node has an empty TTS `script`. |
| `video-aspect-ratio-missing` | error | Video node has no `config.aspect_ratio`. |
| `video-aspect-ratio-invalid` | error | Not in `allowedAspectRatios`. |
| `video-aspect-ratio-mismatch` | error | Valid, but differs from `project.aspectRatio`. |
| `video-duration-missing` | error | `config.duration` is not a finite number. |
| `video-duration-out-of-range` | error | Outside `[minShotDurationSeconds, maxShotDurationSeconds]`. |

Per shot (when `shots` is present):

| Code | Severity | Condition |
| --- | --- | --- |
| `shot-count-mismatch` | error | `shots.length !== videoNodes.length`. |
| `shot-duration-out-of-range` | error | Shot duration missing / non-finite / outside bounds. |
| `shot-node-duration-mismatch` | error | Shot duration differs from its linked video node's `config.duration`. |
| `shot-prompt-draft-empty` | warning | `shot.promptDraft` is empty. |
| `shot-duration-unexpected` | error | Original-story schedule: `project.targetDuration` is 30 or 60, no `referenceVideoUrl`, `workflowMode` is neither `ai_short_reference_fixed` nor `ai_short_video_inspired`, and a shot duration differs from `max(5, ceil(targetDuration / shots.length))` (8 s for 30 s / 4 shots, 10 s for 60 s / 6 shots). |

---

## Rule 4 — `character-references`

*Character bindings and `@图片N` references stay consistent.*

The verifier scans every `video` node prompt for `@图片<digits>` tokens and reads the label immediately following the digits. Known labels (declared character names, longest first, and `项目参考`) are matched exactly; any other label is read up to the next delimiter and treated as unknown.

For each video node:

| Code | Severity | Condition |
| --- | --- | --- |
| `character-reference-invalid-index` | error | Index `< 1` (e.g. `@图片0`). |
| `character-reference-dangling` | error | Index exceeds `config.image_urls.length` (or there are no `image_urls`). |
| `character-reference-unresolved` | error | A `{{nodeId.field}}` placeholder in `config.image_url` or `config.image_urls` does not resolve: the node id (text before the last `.`) is not in `nodes`, or — when `runtime` is supplied — that node has no runtime record or is not `succeeded`. Checked in both static and runtime mode; identical placeholders in one node are reported once. |
| `character-reference-unknown` | error | Label is not a declared character name (and not `项目参考`). Only checked when `characters` is provided. |
| `character-reference-index-conflict` | error | One index maps to two different labels. |
| `character-reference-name-conflict` | error | One label appears at two different indices. |
| `character-reference-unbound` | error | Token names a declared character the linked shot does not bind in `shot.characterIds` — a face mix-up. Checked when `characters` is provided and the node maps to a shot. |
| `character-reference-order` | error | On `mode: 'image-reference'` nodes: the token index differs from the character's slot in the injected character list (`shot.characterIds` order, capped at `maxCharacterReferences`). |
| `character-budget-exceeded` | warning | On `mode: 'image-reference'` nodes: the shot binds more characters than `maxCharacterReferences`. |
| `character-image-missing` | error | On `mode: 'image-reference'` nodes: `image_urls.length` is smaller than the number of bound characters that should be injected. |
| `character-reference-missing` | error | On `mode: 'image-reference'` nodes: the prompt does not contain `@图片<position><name>` for a bound character. |
| `character-reference-unrewritten` | warning | The prompt still contains a bare `@<character name>` or `@项目参考` (not rewritten by `rewritePromptRefs`). |

Workflow level (when `characters` and `shots` are present):

| Code | Severity | Condition |
| --- | --- | --- |
| `character-binding-unknown` | error | A shot's `characterIds` contains an id not declared in `characters` (`shotId` + linked `nodeId` set). |
| `character-orphan` | warning | A declared character is bound to no shot and its name appears in no `video` / `image` prompt. |

Notes:

- Token checks (dangling / unknown / conflicts / unbound) apply to every video mode. The injection completeness checks (`order`, `missing`, `image-missing`, `budget-exceeded`) apply only to `image-reference` nodes — the graph produced for original stories, where character cards are injected. `video-edit` (reference-video / reference-fixed) and `image-to-video` (video-inspired) nodes describe cast without numbered tokens, so they are not required to contain `@图片N` tokens.
- `@图片N项目参考` is always a valid label; project reference images occupy the slots after character cards.
- `character-reference-unresolved` complements `character-reference-dangling`: the dangling check proves the token index lines up with `image_urls.length`, while the unresolved check proves those slots will actually hold images. A dangling placeholder node (e.g. cards dropped by a host-side filter) or a failed character-card run therefore fails the rule even when `image_urls` and the prompt agree. A referenced node's own failure also produces `runtime-status-failed` (rule 2); both are intentionally reported.
- The check is purely syntactic against the workflow snapshot. It cannot know what an image at `image_urls[i]` depicts — it verifies that the materialized graph and prompt agree, which is what makes the provider mapping safe.

---

## Rule 5 — `compose-graph`

*Compose node, its input order and its edges are complete.*

Expected video order: video node ids in `shots` order (each shot's first `linkedNodeIds` entry) when that covers every video node, otherwise the order of video nodes in `nodes`.

| Code | Severity | Condition |
| --- | --- | --- |
| `compose-missing` | error | No compose node while `requireCompose` is true (default: more than one video node). |
| `compose-duplicate` | error | More than one compose node. |
| `compose-no-video-inputs` | error | A compose node exists but there are no video nodes. |
| `compose-input-unknown` | error | `inputNodeIds` lists ids that do not exist in `nodes`. |
| `compose-input-duplicate` | error | `inputNodeIds` repeats an id. |
| `compose-input-order` | error | `inputNodeIds` (as a sequence) differs from the expected video order. |
| `compose-mode-invalid` | error | `compose_mode` is defined and not `'concat'`. |
| `compose-edge-missing` | error | At least one expected video node has no incoming edge to the compose node. |
| `compose-edge-order` | error | No edge is missing, but the incoming edges' source order (or count) differs from the expected order. |
| `compose-input-not-ready` | error | With `runtime`: an expected input node is missing, not `succeeded`, or has no valid output. `nodeId` is the input node. |
| `compose-output-missing` | error | With `runtime`: the compose node itself is missing from `runtime`, not `succeeded`, or has no valid output. |

A workflow with exactly one video node and no compose node passes by default; pass `{ requireCompose: true }` to demand one anyway.

---

## Bounded rework loop: `runQaReworkLoop`

```ts
const result = await runQaReworkLoop({
  initial: { payload, runtime },
  maxRounds: 2,
  verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
  rework: async (candidate, report, round) => {
    // `round` is the 1-based rework attempt number (1..maxRounds)
    return repairFlaggedNodes(candidate, report)
  },
  onRound: (entry) => console.log(entry.round, entry.report.passed, entry.report.score),
})
```

| Option | Default | Meaning |
| --- | --- | --- |
| `initial` | — | Candidate handed to round 0. |
| `verify(candidate, round)` | — | Returns a `QaReport` (sync or async). `round` is 0-based. |
| `rework(candidate, report, round)` | — | Returns a repaired candidate. `round` is 1-based (attempt number). |
| `maxRounds` | `2` | Maximum number of **rework attempts**. Non-finite values throw `TypeError`; negatives clamp to 0; fractions floor. |
| `onRound(entry)` | — | Observer called once per verification round. |

Result:

```ts
interface QaReworkLoopResult<T> {
  passed: boolean
  final: T                         // last verified candidate (the passing one when passed)
  finalReport: QaReport            // report of the last verification round
  totalRounds: number              // verification rounds executed
  reworkAttempts: number           // rework invocations started (<= maxRounds)
  stoppedReason: 'passed' | 'max-rounds' | 'rework-error'
  history: Array<{
    round: number                  // 0 = initial verification
    candidate: T                   // exact candidate verified in this round
    report: QaReport
    reworkTriggered: boolean       // true when this failed round was followed by a rework attempt
    reworkError?: string           // set when the rework attempt for this round threw
  }>
  error?: string                   // message when stoppedReason === 'rework-error'
}
```

Guarantees:

- **Early stop:** `rework` is never called after a passing report. `verify` runs at most `maxRounds + 1` times; `rework` at most `maxRounds` times.
- **Hard cap:** when every round fails, the loop stops after verifying the candidate produced by rework attempt `maxRounds` and returns `stoppedReason: 'max-rounds'` with that final report and the full history.
- **Rework failure:** a throwing / rejecting `rework` is captured: `stoppedReason: 'rework-error'`, `error` set, `final` is the last verified candidate, the failing round's history entry carries `reworkError` and `reworkTriggered: false`, and the loop ends immediately.
- **Verify failure:** a throwing `verify` is a programming error and propagates.
- **Immutability:** the loop never mutates candidates; `history[i].candidate` is the exact object that was verified in round `i`.
- Invalid arguments (non-function `verify` / `rework`) throw `TypeError`.

### Example: the offline demo's repair

`examples/demo.ts` breaks one shot in the original workflow's runtime and repairs only flagged nodes:

```ts
const result = await runQaReworkLoop({
  initial: { payload, runtime: brokenRuntime },
  maxRounds: 2,
  verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
  rework: async (candidate, report) => {
    const next = { ...candidate.runtime }
    const flagged = new Set(report.issues.map((issue) => issue.nodeId).filter(Boolean))
    for (const node of candidate.payload.nodes) {
      if (node.type === 'video' && flagged.has(node.id)) next[node.id] = await rerender(node)
      if (node.type === 'compose') next[node.id] = await recompose(candidate.payload)
    }
    return { ...candidate, runtime: next }
  },
})
```

Round 0: `video-output-missing` + `runtime-status-failed` + `compose-input-not-ready` → `passed: false`, `score: 40`.
Round 1: `passed: true`, `score: 100`, `reworkAttempts: 1`, `stoppedReason: 'passed'`.

---

## Extending

- **Custom output validation:** `verifyStoryboardWorkflow(snapshot, { validateOutputUrl: (url, node) => myCdn.isReachableShape(url) })`. Keep it synchronous and deterministic.
- **Stricter or looser thresholds:** override prompt length / duration bounds / aspect ratios / penalties per call. Hosts with longer template prompts should raise `maxPromptLength`; hosts with 60 s single-take shots should raise `maxShotDurationSeconds`.
- **New rules:** the verifier is a pure function in `src/qa/verify.ts`; add checks in the same collector pattern (`add(ruleId, severity, code, message, suggestion, refs)`) and extend `QA_RULES`, `QaRuleId`, `qaRuleIdSchema` and `qaReportSchema` together so reports stay schema-valid.
- **Host-side pre-checks:** use `pickRuntimeOutputUrl(runtime)` (exported) to read artifact URLs exactly the way the verifier does.
