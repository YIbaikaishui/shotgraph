/**
 * Bridge from director verdicts to the deterministic rerun planner.
 *
 * Only a *confirmed* re-shoot (a reviewer judged a supplied artifact and named the shot) becomes a
 * node-attributed error, so the planner schedules exactly those nodes and the compose nodes that
 * consume them. A shot whose review lacks evidence is never a re-shoot and never a pass: it is
 * reported as awaiting review, and the outcome is not `settled`, so a host that gates on `settled`
 * cannot ship it.
 *
 * The report handed to `planWorkflowRerun` is director-sourced, not a `verifyStoryboardWorkflow`
 * run: it carries only the five rule ids the planner understands, with `director-*` issue codes and
 * a message naming the reviewing agent. Callers must not present it as a QA verifier verdict.
 */
import type { QaIssue, QaReport, QaRuleId } from '../qa/types'
import { planWorkflowRerun } from '../qa/rerun-plan'
import { ShotgraphError } from '../shared/errors'
import { directorShotPhase } from './session'
import type { DirectorRerunInput, DirectorRerunOutcome, DirectorTaskKind } from './types'

/** Rule id a director finding is attributed to, chosen by what the finding refutes. */
const RULE_BY_KIND: Record<DirectorTaskKind, QaRuleId> = {
  'scene-review': 'shot-parameters',
  'continuity-review': 'character-references',
  'performance-review': 'character-references',
}

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, score))
}

function toReport(issues: QaIssue[]): QaReport {
  const errors = issues.filter((issue) => issue.severity === 'error').length
  const warnings = issues.filter((issue) => issue.severity === 'warning').length
  return {
    passed: errors === 0,
    score: clampScore(100 - 20 * errors - 5 * warnings),
    issues,
    rules: [],
    stats: { nodes: 0, videoNodes: 0, imageNodes: 0, audioNodes: 0, composeNodes: 0, errors, warnings },
  }
}

/**
 * Turns the session's confirmed re-shoots into a rerun plan for one stored workflow and attempt.
 * Untouched shots keep their recorded evidence: the planner compares fingerprints, so nothing is
 * regenerated just because a review happened.
 */
export function buildDirectorRerun(input: DirectorRerunInput): DirectorRerunOutcome {
  const { plan, state, payload, attempt, nodeIdByShot, reusePolicy } = input
  if (!plan || !state || !payload || !attempt) {
    throw new ShotgraphError('INVALID_DIRECTOR_PLAN', 'buildDirectorRerun requires a plan, a session state, a payload and an attempt.')
  }
  if (state.workflowId !== plan.workflowId) {
    throw new ShotgraphError('INVALID_DIRECTOR_SESSION', `Session is for workflow "${state.workflowId}", plan is for "${plan.workflowId}".`)
  }

  const issues: QaIssue[] = []
  const reshootShots: string[] = []
  const awaitingReviewShots: string[] = []
  const unmappedShots: string[] = []
  const nodeIds = new Set(payload.nodes.map((node) => node.id))

  for (const shot of plan.shots) {
    const phase = directorShotPhase(shot, state.shots[shot.shotId])
    if (phase === 'approved' || phase === 'pending') continue
    if (phase === 'reinspect-required') {
      awaitingReviewShots.push(shot.shotId)
      continue
    }
    reshootShots.push(shot.shotId)
    const nodeId = nodeIdByShot?.[shot.shotId] ?? shot.shotId
    if (!nodeIds.has(nodeId)) {
      unmappedShots.push(shot.shotId)
      continue
    }
    const shotState = state.shots[shot.shotId]
    const review = state.results
      .filter((result) => result.taskId === shotState?.verdictTaskId)
      .flatMap((result) => result.reviews.filter((entry) => entry.shotId === shot.shotId).map((entry) => ({ entry, agentId: result.agentId })))
      .at(-1)
    const task = plan.tasks.find((candidate) => candidate.id === shotState?.verdictTaskId)
    const agentId = review?.agentId ?? 'unknown-reviewer'
    const reason = review?.entry.reason ?? 'the session recorded a re-shoot verdict without review detail'
    issues.push({
      ruleId: RULE_BY_KIND[task?.kind ?? 'continuity-review'],
      severity: 'error',
      nodeId,
      shotId: shot.shotId,
      code: `director-reshoot-${task?.kind ?? 'review'}`,
      message: `Director review by "${agentId}" confirmed a re-shoot of shot "${shot.shotId}" (${reason})`,
      suggestion: `Re-run node "${nodeId}" with the review notes, then re-review it before accepting the shot.`,
    })
  }

  const report = toReport(issues)
  const rerunPlan = planWorkflowRerun(payload, attempt, report, reusePolicy !== undefined ? { reusePolicy } : undefined)
  return {
    reshootShots,
    awaitingReviewShots,
    unmappedShots,
    report,
    plan: rerunPlan,
    settled: rerunPlan.valid
      && rerunPlan.rerun.length === 0
      && awaitingReviewShots.length === 0
      && unmappedShots.length === 0,
    issues,
  }
}
