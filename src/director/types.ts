/**
 * Director work orders — types for the coordination layer that sits between a short-drama
 * storyboard and the executor.
 *
 * The director does not generate anything and does not judge pixels itself. It plans review work
 * (scene / continuity / performance), hands each task to an injectable specialist agent, and keeps
 * the audit trail: who reviewed, at which shot revision, from which artifact, with which verdict.
 * A verdict is only ever `approved` when the review was based on a supplied artifact; everything
 * else stays `reinspect` (cannot judge yet) or `reshoot` (a problem was confirmed).
 */
import type { QaAttempt, QaIssue, QaPlanWorkflowPayload, QaReport, QaRerunPlan, QaReusePolicy } from '../qa/types'

/** The three kinds of review work the director can dispatch. */
export type DirectorTaskKind = 'scene-review' | 'continuity-review' | 'performance-review'

/** A scene groups the shots of one location / beat, in shooting order. */
export interface DirectorScene {
  id: string
  title?: string
  shotIds: string[]
}

/**
 * One prop / wardrobe / appearance state change performed in a shot, e.g. shot 5 removes the
 * glasses (`glasses` → `off`). The state persists until the next change of the same feature.
 */
export interface DirectorContinuityChange {
  shotId: string
  /** Tracked feature, e.g. `glasses`. Compared against declared observations as `feature:state`. */
  feature: string
  /** State the feature takes in this shot and keeps until the next change, e.g. `off`. */
  state: string
  /** Optional directing note (documentation only; never used as evidence). */
  note?: string
}

export interface DirectorShootInput {
  /** Identity of the workflow these shots belong to. */
  workflowId: string
  /** Scenes in shooting order; shot ids must be unique across all scenes. */
  scenes: DirectorScene[]
  /** Continuity changes in shooting order (the planner sorts them by shot position). */
  continuity?: DirectorContinuityChange[]
  /** Extra shots that need a performance review besides the continuity-change shots. */
  performanceShotIds?: string[]
}

/** The state one shot must show, derived from the continuity changes that precede it. */
export interface DirectorContinuityExpectation {
  feature: string
  /** Expected state for every shot of the span. */
  state: string
  /** Shot where the state changes into `state`; the transition itself is not part of the span. */
  changeShotId: string
  /** Shot where the state changes away again, when another change closes the span. */
  untilShotId?: string
}

/**
 * A continuity span: the shots between two state changes that must all show the same state.
 * The acceptance scenario has one span (`glasses: off`, shots 6..17, between shot 5 and 18).
 */
export interface DirectorContinuitySpan extends DirectorContinuityExpectation {
  id: string
  /** The continuity task covering this span. */
  taskId: string
  shotIds: string[]
}

/** One unit of review work: a scope, the shots it covers and the brief the agent receives. */
export interface DirectorTask {
  /** Stable id, e.g. `scene-S2`, `continuity-glasses-after-shot-5`, `performance-shot-5`. */
  id: string
  kind: DirectorTaskKind
  /** Scene id, continuity track id or shot id the task is about. */
  scopeId: string
  title: string
  /** Shots this task must return a verdict for, in shooting order. */
  shotIds: string[]
  /** Brief for the injected reviewer. Evidence is supplied per call and never invented here. */
  brief: string
  /** Present on continuity tasks: what each shot of `shotIds` must show. */
  expectation?: DirectorContinuityExpectation
}

/** A shot as the director tracks it: position, scene, plan revision and expected states. */
export interface DirectorShotPlan {
  shotId: string
  sceneId: string
  /** 1-based shooting order across all scenes. */
  index: number
  /** Plan revision owned by the host (bumped when the shot itself is edited). */
  revision: number
  /** Expected continuity state per tracked feature. A shot with none is untracked. */
  expected: Record<string, string>
}

/** The deterministic output of `planDirectorShoot`: shots, tasks and continuity spans. */
export interface DirectorShootPlan {
  workflowId: string
  shots: DirectorShotPlan[]
  tasks: DirectorTask[]
  spans: DirectorContinuitySpan[]
}

/**
 * What the host can show a reviewer about one shot. `artifacts` is the only thing that can
 * authorize an `approved` or `reshoot` verdict: an empty list means "nothing to judge".
 */
export interface DirectorShotEvidence {
  /** Rendered clip / key frame URLs the review is based on. */
  artifacts: string[]
  /** Machine-readable observations extracted from the artifact, e.g. `glasses:on`. */
  observations?: string[]
  /** Optional human note. */
  note?: string
}

/** Evidence keyed by shot id. A shot missing from this map has no evidence at all. */
export type DirectorEvidence = Record<string, DirectorShotEvidence>

/**
 * `approved` — the artifact shows the shot is right (only with evidence);
 * `reshoot` — a problem was confirmed in the artifact (generation budget will be spent);
 * `reinspect` — cannot judge yet (missing / insufficient evidence); never counts as a pass.
 */
export type DirectorShotVerdict = 'approved' | 'reshoot' | 'reinspect'

export interface DirectorShotReview {
  shotId: string
  verdict: DirectorShotVerdict
  reason: string
  /** Observations the reviewer states it saw. Recorded verbatim, never merged across shots. */
  observations?: string[]
}

/** What a specialist agent returns for one task. */
export interface DirectorReviewResult {
  taskId: string
  /** Reviewing specialist. Required: a finding without an author is not audit evidence. */
  agentId: string
  reviews: DirectorShotReview[]
  note?: string
}

/** The request handed to an injected reviewer. */
export interface DirectorReviewRequest {
  task: DirectorTask
  workflowId: string
  /** Only the evidence the host supplied for this task's shots; never backfilled. */
  evidence: Record<string, DirectorShotEvidence>
  /** Shot revisions the task was dispatched for; an approval applies to these revisions only. */
  revisions: Record<string, number>
}

/** Injectable specialist agent (a real model, a human-in-the-loop queue, or an offline script). */
export interface DirectorReviewPort {
  /** Stable reviewer id recorded with every finding, e.g. `continuity-reviewer`. */
  id: string
  review: (request: DirectorReviewRequest) => Promise<DirectorReviewResult> | DirectorReviewResult
}

/** One specialist per review kind; a missing reviewer leaves that kind's tasks un-dispatchable. */
export interface DirectorReviewers {
  scene?: DirectorReviewPort
  continuity?: DirectorReviewPort
  performance?: DirectorReviewPort
}

export type DirectorTaskStatus = 'pending' | 'dispatched' | 'done'

/** Persisted progress of one task: the work order id is the idempotency key of the dispatch. */
export interface DirectorTaskState {
  id: string
  status: DirectorTaskStatus
  /** Work order id assigned on dispatch; stable across resume, so a retry cannot double-dispatch. */
  workOrderId?: string
  /** 1 after the first dispatch; `redispatch()` increments it. */
  dispatchCount: number
  /** Session version at which the current work order was created. */
  dispatchedAtVersion?: number
  /** Shot revisions the work order asks about. */
  requestedRevisions?: Record<string, number>
  /** Reviewer id the order was assigned to. */
  assignedTo?: string
  /** Session version at which the result was recorded. */
  reviewedAtVersion?: number
  /** Verdict per shot from the recorded result. */
  verdicts?: Record<string, DirectorShotVerdict>
}

/** Persisted state of one shot: revision pointer plus the approval it currently holds. */
export interface DirectorShotState {
  shotId: string
  /** Current plan revision (host-owned). */
  revision: number
  /** Revision a reviewer approved. Holds only while it equals `revision`. */
  approvedRevision?: number
  approvedBy?: string
  approvedAtVersion?: number
  /** Latest recorded verdict and the task that produced it. */
  verdict?: DirectorShotVerdict
  verdictTaskId?: string
}

/** Everything needed to resume a director session in another process. */
export interface DirectorSessionState {
  schema: 'shotgraph.director-session.v1'
  workflowId: string
  /** Monotonic session version: every new work order, recorded result or revision bump adds one. */
  version: number
  tasks: Record<string, DirectorTaskState>
  shots: Record<string, DirectorShotState>
  results: DirectorReviewResult[]
  /**
   * Re-review tasks created by `session.reopen(...)` after a confirmed re-shoot or a shot edit.
   * The shoot plan itself is never rewritten; these narrow an existing task to the affected shots.
   */
  followUpTasks: DirectorTask[]
}

/** A dispatched work order handed to an agent (or to the host's agent queue). */
export interface DirectorWorkOrder {
  /** `<taskId>#<dispatchCount>`; the same string is replayed after a resume. */
  id: string
  taskId: string
  kind: DirectorTaskKind
  scopeId: string
  shotIds: string[]
  brief: string
  assignedTo: string
  /** `new` = created by this call, `replayed` = already existed and is returned unchanged. */
  dispatch: 'new' | 'replayed'
  requestedRevisions: Record<string, number>
}

/** Result of `session.review(...)`. */
export interface DirectorReviewOutcome {
  version: number
  completed: Array<{
    taskId: string
    agentId: string
    verdicts: Record<string, DirectorShotVerdict>
    /** Shots whose non-reinspect verdict was downgraded because no artifact was supplied. */
    downgraded: string[]
    /** Shots whose declared observation contradicts the expected continuity state. */
    contradicted: string[]
  }>
  skipped: Array<{ taskId: string; reason: 'already-reviewed' }>
  /** Shots without usable evidence, per task — never approved, never planned for regeneration. */
  missingEvidence: Array<{ taskId: string; shotIds: string[] }>
}

export type DirectorShotPhase = 'approved' | 'reshoot-required' | 'reinspect-required' | 'pending'

/** Counts by phase, in shooting order. */
export interface DirectorApprovals {
  approved: string[]
  reshootRequired: string[]
  reinspectRequired: string[]
  pending: string[]
}

export interface DirectorRerunInput {
  plan: DirectorShootPlan
  state: DirectorSessionState
  /** Current materialized workflow the shots map onto. */
  payload: QaPlanWorkflowPayload
  /** Recorded execution evidence the rerun planner compares against. */
  attempt: QaAttempt
  /** Shot id → executing node id. Default: the shot id is the node id. */
  nodeIdByShot?: Record<string, string>
  reusePolicy?: QaReusePolicy
}

/** Bridge between director verdicts and the deterministic rerun planner. */
export interface DirectorRerunOutcome {
  /** Confirmed re-shoots, in shooting order (a reviewer saw the problem in an artifact). */
  reshootShots: string[]
  /** Shots that cannot be judged yet: nothing approved, nothing planned for regeneration. */
  awaitingReviewShots: string[]
  /** Re-shoot findings that name no executable node, so the planner cannot express them. */
  unmappedShots: string[]
  /** The review report handed to `planWorkflowRerun` (director-sourced, not a QA verifier run). */
  report: QaReport
  /** The deterministic plan: which nodes may be reused, which must rerun. */
  plan: QaRerunPlan
  /** True when the plan is valid, nothing reruns, and nothing is waiting for review. */
  settled: boolean
  /** Issues the report was built from, for hosts that want the human-readable findings. */
  issues: QaIssue[]
}
