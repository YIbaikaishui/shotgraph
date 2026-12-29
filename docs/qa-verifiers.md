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
  planWorkflowRerun,
  nodeFingerprint,
  type QaAttempt,
  type QaRerunPlan,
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

## Rerun planning: `planWorkflowRerun` and `nodeFingerprint`

Before paying for generation again, a host wants to know which nodes must rerun and which recorded
outputs may be kept. The planner is a **pure, synchronous, zero-dependency** function in the
`shotgraph/qa` entry (also exported from the package root). It never calls a provider, never touches
the network, never writes files and never reads the clock.

```ts
import { nodeFingerprint, planWorkflowRerun, type QaAttempt } from 'shotgraph/qa'
// or from 'shotgraph'

const plan = planWorkflowRerun(storedWorkflow.payload, attempt, report)
// plan.valid, plan.rerun[], plan.reuse[], plan.blocked[], plan.skipped[], plan.nodes[], plan.blockers[]
```

**Reuse is a cost decision, not a correctness guarantee.** A node is planned for reuse when the
inputs that feed it are provably the same inputs its recorded output was produced from. The planner
cannot prove the recorded artifact is still reachable (no network), that the provider is
deterministic, or that the output was any good — that is what the QA gate is for. A `reuse` entry
means "you may skip paying for this node"; it is never a promise that the artifact exists or matches
a fresh render.

### Input: `QaAttempt`

The attempt is **caller-supplied provenance** — the planner does not persist attempts and never
backfills evidence from the current graph:

```ts
interface QaAttempt {
  runId: string
  /** Must equal `payload.id` (the stored workflow id); a payload without `id` is planned as this workflow. */
  workflowId: string
  /** Optional step number scopes reuse; a different attempt number is a different attempt. */
  attemptNumber?: number
  nodes: Record<string, QaNodeRuntime & {
    /** Fingerprint recorded at attempt time (sha256 hex from `nodeFingerprint`). */
    fingerprint?: string
    /** Optional resolved inputs the node consumed, e.g. compose `inputNodeIds[i]`. */
    inputs?: Record<string, string>
  }>
}
```

- **No history, no reuse.** A node missing from `attempt.nodes`, without a `fingerprint`, with a
  `status` other than `'succeeded'`, or without a non-empty artifact URL (`outputUrl` /
  `outputs.output_url` / `video_url` / `audio_url` / `image_url` / `url`) is planned to **rerun**
  with the matching reason (`runtime-missing`, `fingerprint-missing`, `status-not-succeeded`,
  `output-missing`). The planner never fills a missing fingerprint in from the current config.
- **An attempt belongs to one workflow.** When the payload carries an `id` that differs from
  `attempt.workflowId`, the plan is `valid: false` with an `attempt-mismatch` blocker, nothing is
  reused and every executable node is marked `rerun` with `attempt-mismatch`. There is no
  cross-workflow content matching: the same graph bytes under another workflow id is still not
  reused.

### Fingerprints: `nodeFingerprint(payload, nodeId, attemptNumber = 1)`

A sha256 over the canonical JSON of everything that determines a node's computation:

- the node's `type`, its **execution-relevant config** (`prompt`, `duration`, `aspect_ratio`,
  `model`, `mode`, `image_url`, `image_urls`, `audio_url`, `sourceVideoUrl`, `script`, `inputNodeIds`,
  … — cosmetic fields such as titles, positions, labels are ignored),
- the `attemptNumber` (so a second run of the same graph is a different attempt),
- the resolved `{{nodeId.field}}` artifact references in its config (the literal template text and
  the artifact the upstream attempt recorded),
- every incoming edge: its source, handles, and **the source node's own fingerprint, recursively**.
  Changing an upstream node's prompt, or replacing an upstream node's recorded artifact URL,
  therefore changes every transitive consumer's fingerprint down to compose. Dependency cycles are
  detected and hashed with a cycle marker instead of recursing forever.

The same payload and attempt always produce the same fingerprint, independent of object key order.
`nodeFingerprint` throws `ShotgraphError('INVALID_QA_TARGET')` for an unknown node or a payload
without `nodes` / `edges`, and `ShotgraphError('INVALID_QA_ATTEMPT')` for an attempt number that is
not a positive integer.

### Planning: `planWorkflowRerun(payload, attempt, report?, options?)`

The pass order (each step only adds to a decision; nothing is removed):

1. **Own evidence** — status, artifact, QA attribution, reuse policy. `text` nodes are static and
   go to `skipped`.
2. **Fingerprint comparison** — compare each executable node's current fingerprint against the
   *recorded* one. Differs (or absent) → `rerun` with `input-changed` (or `fingerprint-missing`).
   A consumer whose succeeded producer recorded no readable artifact gets `runtime-missing` on the
   consumer and reruns; a missing record for the producer itself is the producer's
   `runtime-missing` rerun, which then propagates as `upstream-rerun`.
3. **Propagation** — a node planned to rerun makes every consumer rerun (`upstream-rerun`); a
   blocked node blocks every consumer (`upstream-blocked`). Consumers are found through edges and
   through `{{nodeId.field}}` placeholders, transitively.
4. **Compose recorded inputs** — a compose attempt may record the resolved concat slots
   (`inputNodeIds[i]` → URL). Any recorded slot whose current resolution differs marks the compose
   stale (`input-changed`) even if a handcrafted fingerprint matched; likewise a recorded slot set
   that never had an artifact for some `inputNodeIds[i]` when that slot now resolves to one.
5. **QA report attribution** — every error-severity issue carrying a `nodeId` forces that node to
   rerun (`qa-error`) and propagates downstream (`upstream-rerun`). Warnings never force a rerun.

### `reusePolicy`

| Value | Meaning |
| --- | --- |
| `'same-inputs'` (default) | Reuse a node when its recorded evidence matches the current inputs. |
| `'never'` | Never reuse: every executable node is `rerun` with `reuse-policy-never`, even when the fingerprint matches and the status succeeded. Superseded downstream reasons are still reported. |
| anything else | Throws `ShotgraphError('INVALID_QA_PLAN_OPTIONS')`. |

### Result: `QaRerunPlan`

```ts
interface QaRerunPlan {
  runId?: string
  workflowId: string
  reusePolicy: QaReusePolicy
  valid: boolean                 // false when blockers[] is non-empty
  blockers: QaRerunReasonDetail[] // workflow-level: attempt-mismatch, invalid graph, unattributable QA error
  rerun: string[]                // executable node ids to execute, payload order
  reuse: string[]                // executable node ids whose recorded outputs may be kept
  blocked: string[]              // executable node ids that must not run until blockers are fixed
  skipped: string[]              // static text nodes
  nodes: QaRerunNodePlan[]       // per node: action, reasons[], details[], fingerprint, recordedFingerprint
  counts: { nodes: number; rerun: number; reuse: number; blocked: number; skipped: number }
}
```

`rerun`, `reuse` and `blocked` are disjoint and together cover every executable node in payload
order; `nodes` preserves payload order too. The same payload + attempt + report + options always
returns the same plan field for field, and the inputs are never mutated.

### `rerun` vs `blocked` vs `valid: false`

- **A `rerun` is scheduleable.** Missing history, a changed input, a changed upstream artifact, a
  failed status, an empty output URL, a node-attributed QA error, a missing compose edge target's
  artifact, or a bumped attempt number — all of these mean "run this again", and downstream
  consumers rerun too.
- **A `blocked` node is not scheduleable.** Only structurally invalid graphs produce it: a
  `{{nodeId.field}}` pointing at a node that does not exist, a static `text` node, or an unknown
  artifact field; a malformed template; a compose `inputNodeIds` list with unknown, duplicate,
  missing-edge, wrong-order or self references; a dangling edge (the known endpoint is blocked);
  a dependency cycle (every member and every downstream node is blocked). The named node and its
  downstream carry `invalid-reference` / `dependency-cycle` / `compose-inputs-missing` /
  `upstream-blocked`, while unrelated nodes may remain `reuse` for inspection. A cycle never
  recurses infinitely.
- **`valid: false`** means the plan as a whole must not be executed: at least one blocker exists.
  Blockers are either graph-structural, an `attempt-mismatch`, an `attempt-invalid`, or an
  unattributable QA error — an error with no `nodeId` (workflow-level, e.g.
  `project-aspect-ratio-invalid`), an error naming an unknown node, one naming a non-executable
  `text` node, or a malformed report object (`qa-ambiguous-error`). A report with no errors,
  warnings only, or no report at all never blocks.

Blockers and node reasons are stable codes (`QaRerunReason`), each with a human-readable `message`
and, where one exists, the `nodeId` or input it points at:

| Code | Where | Meaning |
| --- | --- | --- |
| `reuse-policy-never` | node | policy `never` forced a rerun |
| `status-not-succeeded` | node | the attempt recorded a status other than `succeeded` |
| `output-missing` | node | recorded status succeeded but no non-empty artifact URL |
| `input-changed` | node | own config, upstream artifact or compose slot differs from the attempt |
| `runtime-missing` | node | no runtime record, or a succeeded producer has no readable artifact |
| `fingerprint-missing` | node | the attempt has no fingerprint for this node (never backfilled) |
| `attempt-mismatch` | blocker | payload workflow id ≠ attempt workflow id |
| `attempt-invalid` | blocker | attempt lacks `nodes`, or invalid `attemptNumber` |
| `qa-error` | node | a QA report error names this node |
| `qa-ambiguous-error` | blocker | a QA error that cannot be tied to an executable node |
| `upstream-rerun` | node | an upstream node reruns (or has a QA error) so this one must too |
| `upstream-blocked` | node | an upstream node is blocked |
| `invalid-reference` | node/blocker | dangling `{{…}}` placeholder, dangling edge, compose list error, malformed template |
| `dependency-cycle` | node/blocker | cycle, self input, or duplicate node id |
| `reference-missing` | node (detail) | a valid placeholder's producer has no usable artifact in this attempt (rerun, not block) |
| `compose-inputs-missing` | node/blocker | compose has no inputs, or an input has no edge to the compose node |

### Rerunning from the CLI

`examples/replay-shot.ts` prints the plan for one stored workflow and recorded attempt, offline and
without writing anything:

```bash
npx tsx examples/replay-shot.ts tmp/demo              # plan the demo's failed video-shot-5 attempt
npx tsx examples/replay-shot.ts tmp/demo --never      # force every node to rerun
npx tsx examples/replay-shot.ts <dir> [workflow] [attempt] [--same-inputs|--never]
```

Exit codes: `0` plan valid (informational — `rerun[]` lists work the host still has to perform),
`1` plan blocked (`valid: false`), `2` artifacts missing or unreadable. `examples/qa-only.ts`
verifies each stored `<mode>.workflow.json` **statically** by default and never reads
`*.attempt.json` (after `npm run demo`, `npx tsx examples/qa-only.ts tmp/demo` prints
`4/4 workflows passed the QA gate.` and exits `0`, with rules 1 and 2 listed as skipped). Pass
`--attempts` to gate against recorded history: the sibling `<mode>.attempt.json` becomes the
`runtime` evidence (rules 1, 2 and the runtime half of rule 5 run), the demo's failed
`video-shot-5` history fails `original.workflow.json` (`QA 40/100`, `3/4 workflows passed the QA
gate.`, exit `1`), and an attempt file that exists but cannot be parsed fails as
`unreadable attempt evidence`. A workflow without an attempt file stays in static mode under the
opt-in.

On the offline demo's failed `video-shot-5` attempt (`run-original-0001`, `attempt-1`), the measured
plan is:

```
Replay plan for wf-0001 (run run-original-0001, policy same-inputs) — valid: true
  reuse   charcard-1, charcard-2, charcard-3, ai-short-primary-image
  reuse   video-shot-1, video-shot-2, video-shot-3, video-shot-4, video-shot-6
  rerun   video-shot-5        — qa-error, status-not-succeeded
  rerun   compose-final       — input-changed, upstream-rerun
Rerun (2): video-shot-5, compose-final
Reuse (9): charcard-1, charcard-2, charcard-3, ai-short-primary-image, video-shot-1, video-shot-2, video-shot-3, video-shot-4, video-shot-6
```

The five healthy shots were recorded with the same inputs they have now, so they are reusable; only
the failed shot and the compose that consumes its artifact must run again. With `--never` the same
attempt reuses nothing (`Reuse (0)`, `Rerun (11)`).

### In-place retries: a local repair is not a new attempt

`attemptNumber` scopes reuse for a **whole-workflow** run: a different attempt number (or a new
whole-workflow attempt's fresh fingerprints) never reuses the old records, and that stays true. A
**partial retry** — fixing the failed node and the nodes downstream of it while keeping the rest —
is the same attempt and must not bump the number, or every untouched node would suddenly look
stale. The helpers exported from `shotgraph/qa` record such a retry structurally, without diffing
configs or re-deriving fingerprints from anything but the settled record:

```ts
import {
  carryForwardAttempt, recordNodeRetries, recordNodeRetry, resolveRecordedInputs,
} from 'shotgraph/qa'

// 1) When the attempt was first recorded (or any node executed): pin its fingerprint to the
//    attempt number that produced the artifact, with the inputs read back from the runtime.
const evidence = recordNodeRetry(payload, { nodeId: 'video-shot-5', attemptNumber: 1, runtime }).evidence

// 2) After the host executed exactly plan.rerun inside the same attempt:
const applied = recordNodeRetries(payload, attempt, plan.rerun, nextRuntime)
const repaired = carryForwardAttempt(attempt, applied)   // same runId, same attemptNumber
```

- `recordNodeRetries(payload, previous, rerun, runtime)` builds the evidence for exactly the nodes
  the plan re-executed, at the attempt's own number, with resolved `inputs` taken from the runtime
  (`resolveRecordedInputs`: placeholders and compose `inputNodeIds[i]` slots). A node whose recorded
  entry failed and is now succeeded is listed in `supersedes` (`<nodeId>:failed`); a rerun node the
  host recorded no runtime entry for is an error.
- `carryForwardAttempt(previous, applied)` keeps every untouched node's recorded entry **verbatim**
  (same object: status, artifact URL, fingerprint, inputs) and replaces only the nodes in
  `applied.nodes`. Replacing a recorded failure requires its explicit supersession; superseding a
  record that had succeeded, or one for another node, throws `INVALID_QA_ATTEMPT`. A different
  `attemptNumber` is refused — start a new `QaAttempt` instead. Nothing missing is backfilled.
- Re-planning the repaired workflow against the repaired attempt with the passing report therefore
  yields `valid: true`, `rerun: []` and every executable node reused. An edit afterwards still
  invalidates only that node and its consumers.
- `compose` recorded inputs: a slot the record never had an artifact for (its producer had failed)
  is not evidence of what the export contained, so if that slot now resolves to an artifact the
  recorded export predates an input → `input-changed` and compose reruns.

The offline demo proves this end to end. `npm run demo` plans the failed attempt (rerun
`video-shot-5`, `compose-final`; reuse 9), records the host's partial retry in the same attempt 1
(`run-original-0001`), and re-plans with the passing report:

```
repairedAttempt  run-original-0001 · wf-0001 · attemptNumber 1 · rerun nodes video-shot-5, compose-final
postReworkPlan   valid: true · reuse 11 · rerun 0
```

The 9 unchanged nodes keep the exact recorded fingerprints/artifacts; the two rerun nodes carry new
succeeded evidence; the unchanged workflow with the passing report plans **zero reruns**. Both facts
are asserted in `tests/e2e-demo.test.ts` and `tests/rerun-plan.test.ts`.

---

## Extending

- **Custom output validation:** `verifyStoryboardWorkflow(snapshot, { validateOutputUrl: (url, node) => myCdn.isReachableShape(url) })`. Keep it synchronous and deterministic.
- **Stricter or looser thresholds:** override prompt length / duration bounds / aspect ratios / penalties per call. Hosts with longer template prompts should raise `maxPromptLength`; hosts with 60 s single-take shots should raise `maxShotDurationSeconds`.
- **New rules:** the verifier is a pure function in `src/qa/verify.ts`; add checks in the same collector pattern (`add(ruleId, severity, code, message, suggestion, refs)`) and extend `QA_RULES`, `QaRuleId`, `qaRuleIdSchema` and `qaReportSchema` together so reports stay schema-valid.
- **Host-side pre-checks:** use `pickRuntimeOutputUrl(runtime)` (exported) to read artifact URLs exactly the way the verifier does.
