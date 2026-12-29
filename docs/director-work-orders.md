# Director work orders

A short drama does not fail because nobody wrote a prompt. It fails after the prompts worked: nobody
noticed that the character took her glasses off in shot 5 and the model put them back on in shot 12,
nobody could say which approvals survived a shot rewrite, and an interrupted render either re-paid for
finished shots or quietly shipped a half-finished cut.

The director layer answers those three questions with data, not with another always-on agent:

| Question | Answer |
| --- | --- |
| Who still has to look at this shot, and at which revision? | `planDirectorShoot` + `DirectorSession` |
| Does an approval still hold after an edit or a re-shoot? | per-shot `approvedRevision` pointers |
| What must actually be regenerated, and what may be reused? | `buildDirectorRerun` → `planWorkflowRerun` |

Everything here is a **library**: no model call, no network, no filesystem, no clock. Reviews go
through injected `DirectorReviewPort`s, so a host wires real specialist agents, a human review queue,
or an offline script. The director never claims a model watched the footage: every verdict records the
reviewer id, the artifact it was based on, and the shot revision it applies to.

```ts
import {
  buildDirectorRerun,
  createDirectorSession,
  planDirectorShoot,
  type DirectorEvidence,
  type DirectorReviewers,
} from 'shotgraph'

const plan = planDirectorShoot({
  workflowId: 'wf-director-20',
  scenes: [
    { id: 'S1', title: 'Night campus gate', shotIds: ['video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4', 'video-shot-5'] },
    { id: 'S2', title: 'Dorm corridor', shotIds: ['video-shot-6', /* … */ 'video-shot-10'] },
    { id: 'S3', title: 'Stairwell', shotIds: ['video-shot-11', /* … */ 'video-shot-15'] },
    { id: 'S4', title: 'Rooftop', shotIds: ['video-shot-16', /* … */ 'video-shot-20'] },
  ],
  // The acting beats that change a tracked state. The state persists until the next change.
  // A change on the first shot has no earlier state to contrast with, so it opens no span.
  continuity: [
    { shotId: 'video-shot-5', feature: 'glasses', state: 'off' },
    { shotId: 'video-shot-18', feature: 'glasses', state: 'on' },
  ],
})

// The status is whatever this specialist reports; the session gates it on evidence.
const reviewers: DirectorReviewers = {
  scene: {
    id: 'scene-reviewer',
    review: (req) => ({
      taskId: req.task.id,
      agentId: 'scene-reviewer',
      reviews: req.task.shotIds.map((shotId) => ({
        shotId,
        verdict: 'approved' as const,
        reason: 'checked the supplied take',
      })),
    }),
  },
  // continuity: { id: 'continuity-reviewer', review: … },   performance: { … }
}
const evidence: DirectorEvidence = {
  'video-shot-1': { artifacts: ['artifacts/s01-take2.mp4'] },
  // one entry per shot the reviewer actually looked at
}

const session = createDirectorSession(plan, { reviewers })
await session.review(['scene-S1'], evidence)

const outcome = buildDirectorRerun({
  plan,
  state: session.state,
  payload: stored.payload,
  attempt: recordedAttempt, // fingerprints + artifacts of the last execution
  nodeIdByShot: { 'video-shot-12': 'video-s12' }, // only when ids differ
  reusePolicy: 'same-inputs', // optional, default is the planner's own policy
})
```

---

## 1. Describe the shoot

The planner derives the review work and nothing else:

| Kind | Scope | When it is created |
| --- | --- | --- |
| `scene-review` | one scene | one per scene, covering its shots in order |
| `continuity-review` | a **span** between two state changes | for every feature change that has at least one shot after it, before the next change — here shots 6..17 must keep `glasses: off`, and 19..20 must keep them on |
| `performance-review` | one shot | one per change shot (the beat is performed *in* that shot) plus any `performanceShotIds` you list |

Task ids are stable per scope (`scene-S3`, `continuity-glasses-after-video-shot-5`,
`performance-video-shot-18`), so a plan snapshotted in a database still matches the session that resumes
against it. Every task carries a `brief` for the agent and, for continuity tasks, the
`expectation: { feature, state, changeShotId, untilShotId? }` — the shot that switches the state in, and
the one that switches it out again when the span is closed.

Invalid shoot descriptions (duplicate shots or scenes, a change naming an unknown shot, the same
feature changing twice in one shot) throw `ShotgraphError` with `code: 'INVALID_DIRECTOR_PLAN'`.

---

## 2. Dispatch and review

* `dispatch(taskIds?)` — creates (or replays) work orders: `<taskId>#1` the first time, and the same id
  with `dispatch: 'replayed'` on a repeat without bumping the version. With no ids it dispatches every
  open task that has an injected reviewer. A task kind with no reviewer is **not** dispatchable;
  requesting it explicitly throws `DIRECTOR_REVIEWER_MISSING` and leaves it pending.
* `review(taskIds, evidence)` — dispatches (idempotently), calls the reviewer, validates and records
  the result. A task that already has a result is skipped with `already-reviewed`; it never runs twice.
* `record(result, evidence)` — the same normalization for hosts that call their agent themselves.
* `redispatch(taskId)` — a *new* order (`#2`) for a task whose earlier dispatch was lost or cancelled.
  It is the only way to get a second order for the same task, and it bumps `dispatchCount`.

To run everything that has a reviewer in one pass:

```ts
const orders = session.dispatch()
await session.review(orders.map((order) => order.taskId), evidence)
```

### Evidence gates every verdict

A reviewer cannot approve a shot nobody looked at:

* `artifacts: []` (or a missing evidence entry) → the verdict is **forced to `reinspect`**, whatever the
  agent returned, and the shot is listed in `outcome.missingEvidence`. Any earlier approval of that shot
  is cleared. A shot the result does not mention at all is recorded as `reinspect` for the same reason.
* A declared observation (`glasses:on`) that contradicts the task's expectation forces **`reshoot`** even
  if the agent said `approved`; the finding records the contradiction and appears in
  `outcome.completed[].contradicted`. Contradiction is only checked on verdicts backed by an artifact, so
  an observation alone never schedules a regeneration.
* A result must be signed with the reviewer's own `id`, may only name shots inside the task, and may not
  review a shot twice — otherwise `INVALID_DIRECTOR_REVIEW`.

Verdicts are exactly three, and the difference between them is the point:

| Verdict | Meaning | Spend |
| --- | --- | --- |
| `approved` | artifact shows the shot is right, at this revision | none |
| `reshoot` | a problem was confirmed **in the artifact** | one generation |
| `reinspect` | cannot judge yet (no / insufficient evidence) | none — review again |

---

## 3. Progress, revisions and resume

The session persists a monotonic `version` plus per-shot pointers:

```ts
session.approvals()
// { approved: [...], reshootRequired: ['video-shot-12'], reinspectRequired: [], pending: [...] }

session.applyShotRevision('video-shot-3', 2)   // the host edited shot 3
session.phase('video-shot-3')                  // 'pending' — the old approval is stale
session.phase('video-shot-4')                  // 'approved' — untouched, still holds
```

* An approval applies to the revision the task was **dispatched for** (`requestedRevisions`), not to
  whatever the shot is at when the result arrives. Editing a shot mid-review leaves the old approval
  stale instead of silently blessing the new version.
* `reopen(shotIds)` creates narrowed follow-up tasks (`<taskId>#reopen-1`) for the *completed* tasks that
  cover a shot after a re-shoot or an edit. Untouched shots keep their approvals. While a follow-up is
  open the call is idempotent; for a shot that is already approved it throws. Open orders that already
  cover the shot are returned instead of duplicated.
* `session.serialize()` / `resumeDirectorSession(plan, state, reviewers)` round-trip through JSON. The
  plan's task ids, the session's workflow id and the follow-up tasks are validated on resume
  (`INVALID_DIRECTOR_SESSION`), so a session can never be attached to the wrong shoot.

An interruption is therefore cheap: the resumed session re-dispatches nothing (`dispatch: 'replayed'`,
same order id), skips finished reviews, and keeps the version pointer it had.

---

## 4. Bridge to the rerun planner

`buildDirectorRerun` turns each **confirmed** re-shoot into a node-attributed error and hands the report
to `planWorkflowRerun`. The report is director-sourced: `rules: []`, issue codes `director-reshoot-*`,
and the message names the reviewing agent. Do not present it as a `verifyStoryboardWorkflow` result.

The result separates things a host must not merge:

| Field | Meaning |
| --- | --- |
| `reshootShots` | confirmed re-shoots, in shooting order |
| `awaitingReviewShots` | shots waiting on a usable verdict (`reinspect-required`, or still `pending`) — nothing approved, nothing regenerated |
| `unmappedShots` | re-shoots that name no executable node; never guessed into a plan |
| `plan` / `report` / `issues` | the deterministic `QaRerunPlan`, the report it was built from, the findings |
| `settled` | `plan.valid && rerun.length === 0 && no awaiting review && no unmapped` |

### The glasses case (offline, asserted in `tests/director-rerun.test.ts`)

| Step | Result |
| --- | --- |
| 20 shots, 4 scenes, glasses off in shot 5, back on in shot 18 | 8 orders: 4 scene, 2 continuity spans, 2 performance beats |
| continuity review of the 6..17 span | shot 12 declared `glasses:on` → **only** shot 12 is `reshoot` |
| `buildDirectorRerun` on the first cut | `rerun: [video-shot-12, compose-final]`, `reuse: 20` nodes, `settled: false` |
| retake + `reopen('video-shot-12')` + re-review with `glasses:off` | `rerun: []`, `reuse: 22`, `settled: true`, 20/20 shots approved |
| shot 3 edited afterwards (`applyShotRevision`) | shot 3 `pending`, the other 19 stay approved |

Two guarantees worth stating explicitly:

* **A missing artifact never becomes a pass.** With shot 12's evidence removed, the result is
  `awaitingReviewShots: ['video-shot-12']`, `reshootShots: []`, `plan.rerun: []` — no generation is
  planned — and `settled: false`, so a host that gates on `settled` cannot ship it.
* **A review is not a regeneration.** `reinspect` shots do not appear as QA errors, so the planner never
  spends budget on a shot that only needs another look.

The retake row is what the host does after repairing the node: record the retake in the attempt, open
re-review work for shot 12 (`reopen('video-shot-12')`), then call `buildDirectorRerun` again with the
updated session state and attempt. Re-review the retake before approving it; a `reshoot` verdict is only
a request, never proof that the next take is right.

---

## 5. Offline example

```bash
npx tsx examples/director-shoot.ts
```

```
Director work orders — offline (no model call, no network, nothing written)
  planned         20 shots · 8 review orders (4 scene, 2 continuity, 2 performance)
  resumed         2 work orders replayed unchanged at version 6
  continuity      continuity-glasses-after-video-shot-5 → shot 12 confirmed for a re-shoot
  first cut       rerun [video-shot-12, compose-final] · reuse 20 nodes · valid true
  review report   1 error(s) — director-reshoot-continuity-review (video-shot-12)
  retake          re-reviewed scene-S3#reopen-1, continuity-glasses-after-video-shot-5#reopen-1
  settled         rerun [none] · reuse 22 nodes · settled true
  approvals       20/20 shots approved at their current revision, 0 re-shoot, 0 awaiting re-inspection (session version 21)
  note            verdicts above come from the host-declared evidence and the scripted reviewers;
                  no model inspected the footage and no media was generated.
```

The reviewers in that example (`createScriptedReviewers`, exported from the example file) are
deterministic scripts that read declared observations. In production you inject a vision agent (or a
human queue) behind the same port; the session does not care how the verdict was reached, only that it
is signed, evidence-backed and tied to a revision.

---

## 6. Limits

* The director does not judge pixels and cannot tell you a shot is *good*; it enforces that a verdict
  exists, is attributable, and is grounded in a supplied artifact.
* A pending task (never dispatched, or awaiting its reviewer) is not a pass and not a re-shoot; its
  shots also appear in `awaitingReviewShots`, so `settled` stays `false` until every planned shot is
  approved.
* Continuity is tracked over **declared** features (`glasses`, `coat`, `bandage`…). A feature nobody
  declared gets no span and no check.
* `planWorkflowRerun` reuse is a fingerprint decision, not proof of identical output bytes or that a
  recorded URL is still reachable (see `docs/qa-verifiers.md`).
* `reinspect` is a review state, not a QA gate state: `verifyStoryboardWorkflow` knows nothing about it,
  so hosts that ship on QA alone must also gate on `settled`.
