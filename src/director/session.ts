/**
 * Director session — the auditable state of one shoot's review work.
 *
 * A session owns three things the executor must not lose: which review tasks have been dispatched
 * (work order ids are the idempotency keys, so a resume never re-dispatches), which shot revision
 * each approval belongs to (an edited shot loses its approval while its neighbours keep theirs),
 * and the evidence a verdict was based on (no artifact, no pass).
 *
 * It never calls a model by itself: reviews go through injected `DirectorReviewPort`s, so a host
 * can wire a real specialist agent, a human review queue, or an offline script.
 */
import { ShotgraphError } from '../shared/errors'
import { planDirectorShoot } from './plan'
import type {
  DirectorApprovals,
  DirectorEvidence,
  DirectorReviewOutcome,
  DirectorReviewRequest,
  DirectorReviewResult,
  DirectorReviewers,
  DirectorSessionState,
  DirectorShootPlan,
  DirectorShotEvidence,
  DirectorShotPhase,
  DirectorShotPlan,
  DirectorShotReview,
  DirectorShotState,
  DirectorShotVerdict,
  DirectorTask,
  DirectorTaskKind,
  DirectorTaskState,
  DirectorWorkOrder,
} from './types'

export const DIRECTOR_SESSION_SCHEMA = 'shotgraph.director-session.v1'

/** Reviewer slot for each task kind. */
const REVIEWER_KEY: Record<DirectorTaskKind, keyof DirectorReviewers> = {
  'scene-review': 'scene',
  'continuity-review': 'continuity',
  'performance-review': 'performance',
}

export interface DirectorSessionOptions {
  reviewers?: DirectorReviewers
  /** Resumes a serialized session (`session.serialize()`); plan and workflow id must match. */
  state?: DirectorSessionState
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ShotgraphError('INVALID_DIRECTOR_REVIEW', `${label} must be a non-empty string.`)
  }
  return value.trim()
}

/** Initial (nothing dispatched, nothing reviewed) state for a plan. */
export function createDirectorSessionState(plan: DirectorShootPlan): DirectorSessionState {
  const tasks: Record<string, DirectorTaskState> = {}
  for (const task of plan.tasks) {
    tasks[task.id] = { id: task.id, status: 'pending', dispatchCount: 0 }
  }
  const shots: Record<string, DirectorShotState> = {}
  for (const shot of plan.shots) {
    shots[shot.shotId] = { shotId: shot.shotId, revision: shot.revision }
  }
  return {
    schema: DIRECTOR_SESSION_SCHEMA,
    workflowId: plan.workflowId,
    version: 0,
    tasks,
    shots,
    results: [],
    followUpTasks: [],
  }
}

/** Phase of a shot, from its persisted state and the plan's current revision. Pure. */
export function directorShotPhase(planShot: DirectorShotPlan, state: DirectorShotState | undefined): DirectorShotPhase {
  if (!state) return 'pending'
  if (state.verdict === 'reshoot') return 'reshoot-required'
  if (state.verdict === 'reinspect') return 'reinspect-required'
  if (state.approvedRevision !== undefined && state.approvedRevision === planShot.revision) return 'approved'
  return 'pending'
}

/** Shots grouped by phase, in shooting order. Pure. */
export function directorApprovals(plan: DirectorShootPlan, state: DirectorSessionState): DirectorApprovals {
  const approvals: DirectorApprovals = { approved: [], reshootRequired: [], reinspectRequired: [], pending: [] }
  for (const shot of plan.shots) {
    const phase = directorShotPhase(shot, state.shots[shot.shotId])
    if (phase === 'approved') approvals.approved.push(shot.shotId)
    else if (phase === 'reshoot-required') approvals.reshootRequired.push(shot.shotId)
    else if (phase === 'reinspect-required') approvals.reinspectRequired.push(shot.shotId)
    else approvals.pending.push(shot.shotId)
  }
  return approvals
}

/** Parses `feature:state` / `feature=state` observations; anything else is ignored. */
function declaredState(observations: string[], feature: string): string | undefined {
  for (const observation of observations) {
    const match = /^\s*([^:=]+?)\s*[:=]\s*(.+?)\s*$/.exec(observation)
    if (match && match[1] === feature) return match[2]!
  }
  return undefined
}

function usableArtifacts(evidence: DirectorShotEvidence | undefined): string[] {
  return (evidence?.artifacts ?? []).filter((artifact) => typeof artifact === 'string' && artifact.trim() !== '')
}

function validateState(plan: DirectorShootPlan, state: DirectorSessionState): void {
  if (!isRecord(state) || state.schema !== DIRECTOR_SESSION_SCHEMA) {
    throw new ShotgraphError('INVALID_DIRECTOR_SESSION', `A director session state must carry schema "${DIRECTOR_SESSION_SCHEMA}".`)
  }
  if (state.workflowId !== plan.workflowId) {
    throw new ShotgraphError('INVALID_DIRECTOR_SESSION', `Session is for workflow "${state.workflowId}", plan is for "${plan.workflowId}".`)
  }
  if (!Number.isSafeInteger(state.version) || state.version < 0) {
    throw new ShotgraphError('INVALID_DIRECTOR_SESSION', 'Session version must be a non-negative integer.')
  }
  const planTaskIds = plan.tasks.map((task) => task.id)
  const followUps = Array.isArray(state.followUpTasks) ? state.followUpTasks : []
  const knownTaskIds = new Set([...planTaskIds, ...followUps.map((task) => task.id)])
  const stateTaskIds = Object.keys(state.tasks ?? {})
  if (!planTaskIds.every((id) => stateTaskIds.includes(id))) {
    throw new ShotgraphError('INVALID_DIRECTOR_SESSION', 'Session is missing tasks of this plan; re-plan and start a new session.')
  }
  for (const taskId of stateTaskIds) {
    if (!knownTaskIds.has(taskId)) {
      throw new ShotgraphError('INVALID_DIRECTOR_SESSION', `Session has task "${taskId}" that neither the plan nor its follow-ups declare.`)
    }
  }
  for (const followUp of followUps) {
    if (!state.tasks[followUp.id]) {
      throw new ShotgraphError('INVALID_DIRECTOR_SESSION', `Follow-up task "${followUp.id}" has no progress record.`)
    }
  }
  const planShotIds = plan.shots.map((shot) => shot.shotId).sort()
  const stateShotIds = Object.keys(state.shots ?? {}).sort()
  if (planShotIds.join('\u0000') !== stateShotIds.join('\u0000')) {
    throw new ShotgraphError('INVALID_DIRECTOR_SESSION', 'Session shots do not match the plan; re-plan and start a new session.')
  }
}

export class DirectorSession {
  readonly plan: DirectorShootPlan
  private readonly reviewers: DirectorReviewers
  private data: DirectorSessionState

  constructor(plan: DirectorShootPlan, options: DirectorSessionOptions = {}) {
    if (!plan || plan.workflowId === undefined || !Array.isArray(plan.tasks) || !Array.isArray(plan.shots)) {
      throw new ShotgraphError('INVALID_DIRECTOR_PLAN', 'DirectorSession requires a plan built by planDirectorShoot.')
    }
    this.plan = plan
    this.reviewers = options.reviewers ?? {}
    if (options.state) {
      validateState(plan, options.state)
      this.data = clone(options.state)
    } else {
      this.data = createDirectorSessionState(plan)
    }
    if (this.plan.shots.length === 0) {
      throw new ShotgraphError('INVALID_DIRECTOR_PLAN', 'A director plan needs at least one shot.')
    }
  }

  /** Monotonic version of the persisted progress. */
  get version(): number {
    return this.data.version
  }

  /** A deep copy of the persisted state; mutate it only by resuming a new session with it. */
  get state(): DirectorSessionState {
    return clone(this.data)
  }

  serialize(): DirectorSessionState {
    return clone(this.data)
  }

  tasks(): DirectorTaskState[] {
    return this.taskList().map((task) => clone(this.data.tasks[task.id]!))
  }

  task(taskId: string): DirectorTask {
    return clone(this.taskOf(taskId))
  }

  /** Tasks that still need a result, in plan order followed by follow-ups. */
  openTasks(): DirectorTask[] {
    return this.taskList()
      .filter((task) => this.data.tasks[task.id]!.status !== 'done')
      .map((task) => clone(task))
  }

  /** Open tasks whose kind has an injected reviewer: these are dispatchable right now. */
  dispatchableTasks(kind?: DirectorTaskKind): DirectorTask[] {
    return this.openTasks().filter((task) => (kind === undefined || task.kind === kind) && this.reviewerFor(task.kind) !== undefined)
  }

  /**
   * Dispatches work orders. Idempotent: dispatching a task that already has a work order returns
   * the same id with `dispatch: 'replayed'` and does not bump the version — that is what makes an
   * interrupted review resumable without paying the agent twice.
   */
  dispatch(taskIds?: string[]): DirectorWorkOrder[] {
    const ids = taskIds ?? this.dispatchableTasks().map((task) => task.id)
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new ShotgraphError('INVALID_DIRECTOR_DISPATCH', 'dispatch() needs task ids, and this session has no open tasks.')
    }
    return ids.map((taskId) => this.dispatchOne(taskId))
  }

  /** Forces a new work order for a task whose earlier dispatch was lost or cancelled. */
  redispatch(taskId: string): DirectorWorkOrder {
    const task = this.taskOf(taskId)
    const state = this.data.tasks[taskId]!
    if (state.status === 'done') {
      throw new ShotgraphError('INVALID_DIRECTOR_TASK', `Task "${taskId}" is already reviewed; a re-review needs a new task.`)
    }
    const reviewer = this.requireReviewer(task.kind)
    state.dispatchCount += 1
    state.workOrderId = `${taskId}#${state.dispatchCount}`
    state.dispatchedAtVersion = this.data.version + 1
    state.requestedRevisions = this.revisionsOf(task)
    state.assignedTo = reviewer.id
    state.status = 'dispatched'
    this.data.version += 1
    return this.orderOf(task, 'new')
  }

  /**
   * Opens re-review work for shots that must be judged again — after a confirmed re-shoot or a
   * host-side edit. Each completed task covering the shot gets a narrowed follow-up task for that
   * shot only, so untouched shots keep their approvals. Idempotent while a follow-up is still open.
   */
  reopen(shotIds: string | string[]): DirectorTask[] {
    const ids = Array.isArray(shotIds) ? shotIds : [shotIds]
    const created: DirectorTask[] = []
    for (const shotId of ids) {
      if (!this.plan.shots.some((shot) => shot.shotId === shotId)) {
        throw new ShotgraphError('INVALID_DIRECTOR_SHOT', `Unknown shot "${shotId}".`)
      }
      if (this.phase(shotId) === 'approved') {
        throw new ShotgraphError('INVALID_DIRECTOR_TASK', `Shot "${shotId}" is already approved at its current revision; nothing to reopen.`)
      }
      const open = this.taskList().filter((task) => task.shotIds.includes(shotId) && this.data.tasks[task.id]!.status !== 'done')
      if (open.length > 0) {
        created.push(...open.map((task) => clone(task)))
        continue
      }
      const completed = this.taskList().filter((task) => task.shotIds.includes(shotId) && this.data.tasks[task.id]!.status === 'done')
      if (completed.length === 0) {
        throw new ShotgraphError('INVALID_DIRECTOR_TASK', `Shot "${shotId}" has no completed review to reopen.`)
      }
      for (const base of completed) {
        const count = this.data.followUpTasks.filter((task) => task.id.startsWith(`${base.id}#reopen-`)).length + 1
        const task: DirectorTask = {
          ...clone(base),
          id: `${base.id}#reopen-${count}`,
          shotIds: [shotId],
          title: `${base.title} — re-review of shot ${shotId}`,
          brief: `${base.brief} This order is a re-review of shot ${shotId} only, after a re-shoot or a shot edit; judge nothing else.`,
        }
        this.data.followUpTasks.push(task)
        this.data.tasks[task.id] = { id: task.id, status: 'pending', dispatchCount: 0 }
        created.push(clone(task))
      }
      this.data.version += 1
    }
    return created
  }

  /**
   * Dispatches (idempotently) and reviews each task through its injected specialist. Evidence is
   * scoped to the task's shots; the session never extends it. A shot without an artifact can only
   * end as `reinspect`, whatever the agent returned.
   */
  async review(taskIds: string[], evidence: DirectorEvidence = {}): Promise<DirectorReviewOutcome> {
    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      throw new ShotgraphError('INVALID_DIRECTOR_DISPATCH', 'review() needs at least one task id.')
    }
    const outcome: DirectorReviewOutcome = {
      version: this.data.version,
      completed: [],
      skipped: [],
      missingEvidence: [],
    }
    for (const taskId of taskIds) {
      const task = this.taskOf(taskId)
      const state = this.data.tasks[taskId]!
      if (state.status === 'done') {
        outcome.skipped.push({ taskId, reason: 'already-reviewed' })
        continue
      }
      const order = this.dispatchOne(taskId)
      const reviewer = this.requireReviewer(task.kind)
      const scoped: Record<string, DirectorShotEvidence> = {}
      for (const shotId of task.shotIds) {
        const shotEvidence = evidence[shotId]
        if (!shotEvidence) continue
        scoped[shotId] = {
          artifacts: [...shotEvidence.artifacts],
          ...(shotEvidence.observations !== undefined ? { observations: [...shotEvidence.observations] } : {}),
          ...(shotEvidence.note !== undefined ? { note: shotEvidence.note } : {}),
        }
      }
      const missing = task.shotIds.filter((shotId) => usableArtifacts(scoped[shotId]).length === 0)
      if (missing.length > 0) outcome.missingEvidence.push({ taskId, shotIds: missing })

      const request: DirectorReviewRequest = {
        task: clone(task),
        workflowId: this.plan.workflowId,
        evidence: scoped,
        revisions: { ...(order.requestedRevisions ?? {}) },
      }
      const result = await reviewer.review(request)
      if (!result || typeof result !== 'object' || !Array.isArray(result.reviews)) {
        throw new ShotgraphError('INVALID_DIRECTOR_REVIEW', `Reviewer "${reviewer.id}" returned no reviews array for task "${taskId}".`)
      }
      if (typeof result.agentId !== 'string' || result.agentId.trim() !== reviewer.id) {
        throw new ShotgraphError(
          'INVALID_DIRECTOR_REVIEW',
          `Reviewer "${reviewer.id}" must sign its result with its own id, got "${String(result.agentId)}".`,
        )
      }
      const applied = this.applyResult({ ...result, taskId }, scoped)
      outcome.completed.push({ taskId, agentId: reviewer.id, ...applied })
      outcome.version = this.data.version
    }
    outcome.version = this.data.version
    return outcome
  }

  /**
   * Records a result obtained outside `review()` (your own agent loop). Same normalization as
   * `review()`: unknown / duplicated shots are refused, missing evidence forces `reinspect`, a
   * declared observation that contradicts the continuity expectation forces `reshoot`.
   */
  record(result: DirectorReviewResult, evidence: DirectorEvidence = {}): DirectorTaskState {
    this.applyResult(result, evidence)
    return clone(this.data.tasks[result.taskId]!)
  }

  /** Host-owned shot edit: a new revision, which drops the approval of *that* shot only. */
  applyShotRevision(shotId: string, revision: number): DirectorShotState {
    const shot = this.plan.shots.find((candidate) => candidate.shotId === shotId)
    if (!shot) throw new ShotgraphError('INVALID_DIRECTOR_SHOT', `Unknown shot "${shotId}".`)
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new ShotgraphError('INVALID_DIRECTOR_SHOT', 'A shot revision must be a positive integer.')
    }
    const state = this.data.shots[shotId]!
    if (state.revision === revision) return clone(state)
    shot.revision = revision
    state.revision = revision
    this.data.version += 1
    return clone(state)
  }

  phase(shotId: string): DirectorShotPhase {
    const shot = this.plan.shots.find((candidate) => candidate.shotId === shotId)
    if (!shot) throw new ShotgraphError('INVALID_DIRECTOR_SHOT', `Unknown shot "${shotId}".`)
    return directorShotPhase(shot, this.data.shots[shotId])
  }

  approvals(): DirectorApprovals {
    return directorApprovals(this.plan, this.data)
  }

  private taskOf(taskId: string): DirectorTask {
    const task = this.taskList().find((candidate) => candidate.id === taskId)
    if (!task) throw new ShotgraphError('INVALID_DIRECTOR_TASK', `Unknown director task "${taskId}".`)
    return task
  }

  private taskList(): DirectorTask[] {
    return [...this.plan.tasks, ...this.data.followUpTasks]
  }

  private reviewerFor(kind: DirectorTaskKind) {
    return this.reviewers[REVIEWER_KEY[kind]]
  }

  private requireReviewer(kind: DirectorTaskKind) {
    const reviewer = this.reviewerFor(kind)
    if (!reviewer) {
      throw new ShotgraphError(
        'DIRECTOR_REVIEWER_MISSING',
        `No "${kind}" reviewer is injected; inject one before dispatching that kind of work.`,
      )
    }
    return reviewer
  }

  private revisionsOf(task: DirectorTask): Record<string, number> {
    const revisions: Record<string, number> = {}
    for (const shotId of task.shotIds) {
      const shot = this.plan.shots.find((candidate) => candidate.shotId === shotId)
      if (shot) revisions[shotId] = shot.revision
    }
    return revisions
  }

  private orderOf(task: DirectorTask, dispatch: 'new' | 'replayed'): DirectorWorkOrder {
    const state = this.data.tasks[task.id]!
    return {
      id: state.workOrderId!,
      taskId: task.id,
      kind: task.kind,
      scopeId: task.scopeId,
      shotIds: [...task.shotIds],
      brief: task.brief,
      assignedTo: state.assignedTo!,
      dispatch,
      requestedRevisions: { ...(state.requestedRevisions ?? {}) },
    }
  }

  private dispatchOne(taskId: string): DirectorWorkOrder {
    const task = this.taskOf(taskId)
    const state = this.data.tasks[taskId]!
    if (state.status === 'done') {
      throw new ShotgraphError('INVALID_DIRECTOR_TASK', `Task "${taskId}" is already reviewed; a re-review needs a new task.`)
    }
    const reviewer = this.requireReviewer(task.kind)
    if (state.status === 'dispatched' && state.workOrderId) return this.orderOf(task, 'replayed')
    state.status = 'dispatched'
    state.dispatchCount = 1
    state.workOrderId = `${taskId}#1`
    state.dispatchedAtVersion = this.data.version + 1
    state.requestedRevisions = this.revisionsOf(task)
    state.assignedTo = reviewer.id
    this.data.version += 1
    return this.orderOf(task, 'new')
  }

  private applyResult(
    result: DirectorReviewResult,
    evidence: DirectorEvidence,
  ): { verdicts: Record<string, DirectorShotVerdict>; downgraded: string[]; contradicted: string[] } {
    const task = this.taskOf(nonEmpty(result?.taskId, 'DirectorReviewResult.taskId'))
    const taskState = this.data.tasks[task.id]!
    if (!isRecord(result) || !Array.isArray(result.reviews)) {
      throw new ShotgraphError('INVALID_DIRECTOR_REVIEW', `Result for task "${task.id}" has no reviews array.`)
    }
    const agentId = nonEmpty(result.agentId, 'DirectorReviewResult.agentId')
    if (taskState.status === 'done') {
      throw new ShotgraphError('INVALID_DIRECTOR_TASK', `Task "${task.id}" already has a recorded result; a re-review needs a new task.`)
    }
    const byShot = new Map<string, DirectorShotReview>()
    for (const review of result.reviews) {
      const shotId = nonEmpty(review?.shotId, 'DirectorShotReview.shotId')
      if (!task.shotIds.includes(shotId)) {
        throw new ShotgraphError('INVALID_DIRECTOR_REVIEW', `Task "${task.id}" covers no shot "${shotId}".`)
      }
      if (byShot.has(shotId)) {
        throw new ShotgraphError('INVALID_DIRECTOR_REVIEW', `Task "${task.id}" received two reviews for shot "${shotId}".`)
      }
      if (review.verdict !== 'approved' && review.verdict !== 'reshoot' && review.verdict !== 'reinspect') {
        throw new ShotgraphError('INVALID_DIRECTOR_REVIEW', `Shot "${shotId}" has unknown verdict "${String(review.verdict)}".`)
      }
      byShot.set(shotId, review)
    }

    const revisions = taskState.requestedRevisions ?? this.revisionsOf(task)
    const verdicts: Record<string, DirectorShotVerdict> = {}
    const downgraded: string[] = []
    const contradicted: string[] = []
    const normalized: DirectorShotReview[] = []

    for (const shotId of task.shotIds) {
      const review = byShot.get(shotId)
      const artifacts = usableArtifacts(evidence[shotId])
      let verdict: DirectorShotVerdict = review?.verdict ?? 'reinspect'
      let reason = review?.reason?.trim() || 'The reviewer returned no verdict for this shot.'
      if (verdict !== 'reinspect' && artifacts.length === 0) {
        verdict = 'reinspect'
        downgraded.push(shotId)
        reason = `${reason} (downgraded to reinspect: no artifact evidence was supplied)`
      }
      if (task.expectation && verdict !== 'reinspect') {
        const observations = [
          ...(evidence[shotId]?.observations ?? []),
          ...(review?.observations ?? []),
        ]
        const declared = declaredState(observations, task.expectation.feature)
        if (declared !== undefined && declared !== task.expectation.state) {
          // A declared observation is direct evidence: it cannot end in `approved`.
          verdict = 'reshoot'
          contradicted.push(shotId)
          reason = `${reason} (declared ${task.expectation.feature}:${declared} contradicts the expected ${task.expectation.feature}:${task.expectation.state})`
        }
      }
      verdicts[shotId] = verdict
      normalized.push({
        shotId,
        verdict,
        reason,
        ...(review?.observations !== undefined ? { observations: [...review.observations] } : {}),
      })

      const shotState = this.data.shots[shotId]!
      const approvedRevision = revisions[shotId] ?? shotState.revision
      if (verdict === 'approved') {
        shotState.approvedRevision = approvedRevision
        shotState.approvedBy = agentId
        shotState.approvedAtVersion = this.data.version + 1
      } else {
        delete shotState.approvedRevision
        delete shotState.approvedBy
        delete shotState.approvedAtVersion
      }
      shotState.verdict = verdict
      shotState.verdictTaskId = task.id
    }

    taskState.status = 'done'
    taskState.verdicts = { ...verdicts }
    taskState.reviewedAtVersion = this.data.version + 1
    this.data.results.push({
      taskId: task.id,
      agentId,
      reviews: normalized,
      ...(result.note !== undefined ? { note: result.note } : {}),
    })
    this.data.version += 1
    return { verdicts, downgraded, contradicted }
  }
}

export function createDirectorSession(plan: DirectorShootPlan, options: DirectorSessionOptions = {}): DirectorSession {
  return new DirectorSession(plan, options)
}

/** Resumes a serialized session; the plan must be the one the state was created from. */
export function resumeDirectorSession(
  plan: DirectorShootPlan,
  state: DirectorSessionState,
  reviewers?: DirectorReviewers,
): DirectorSession {
  return new DirectorSession(plan, { state, reviewers })
}

/** Convenience: plan the shoot and open a session in one call. */
export function openDirectorSession(input: Parameters<typeof planDirectorShoot>[0], reviewers?: DirectorReviewers): DirectorSession {
  return new DirectorSession(planDirectorShoot(input), { reviewers })
}
