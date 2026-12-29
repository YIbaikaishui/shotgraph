/**
 * Planner logic shared by the zero-network CLI examples (`qa-only.ts`, `replay-shot.ts`).
 * Imports only from `shotgraph/qa` (through `./index`) so it stays in the QA entry closure:
 * no LangGraph, no zod, no filesystem here — the callers own reading the stored files.
 */
import {
  ShotgraphError,
  planWorkflowRerun,
  verifyStoryboardWorkflow,
  type QaAttempt,
  type QaNodeRuntime,
  type QaPlanWorkflowPayload,
  type QaReport,
  type QaRerunPlan,
  type QaRerunPlanOptions,
  type QaWorkflowSnapshot,
} from './index'

export interface StoredWorkflowFile {
  id?: string
  title?: string
  payload?: QaPlanWorkflowPayload
}

/**
 * Reads an attempt JSON file written by an executor (or the demo's `*.attempt.json`). A missing
 * or malformed record is an explicit error — never silently replaced with an empty attempt or
 * with evidence derived from the current configuration.
 */
export function parseAttemptFile(text: string, fileName: string): QaAttempt {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `${fileName} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `${fileName} must be a JSON object with runId, workflowId and nodes.`)
  }
  const candidate = parsed as Partial<QaAttempt>
  if (typeof candidate.runId !== 'string' || !candidate.runId.trim()) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `${fileName} has no non-empty runId.`)
  }
  if (typeof candidate.workflowId !== 'string' || !candidate.workflowId.trim()) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `${fileName} has no non-empty workflowId.`)
  }
  if (!candidate.nodes || typeof candidate.nodes !== 'object' || Array.isArray(candidate.nodes)) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `${fileName} has no nodes record.`)
  }
  return parsed as QaAttempt
}

/** Runtime evidence recorded for one attempt, without the planner-only fingerprint/inputs fields. */
export function runtimeFromAttempt(attempt: QaAttempt): Record<string, QaNodeRuntime> {
  const runtime: Record<string, QaNodeRuntime> = {}
  if (!attempt.nodes || typeof attempt.nodes !== 'object' || Array.isArray(attempt.nodes)) {
    return runtime
  }
  for (const [nodeId, entry] of Object.entries(attempt.nodes)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const { status, outputUrl, outputs, error, taskId } = entry
    runtime[nodeId] = { status, outputUrl, outputs, error, taskId }
  }
  return runtime
}

/**
 * Builds the QA snapshot for one stored workflow. With an attempt, its recorded nodes become the
 * `runtime` evidence (so rules 1, 2 and the runtime half of rule 5 are evaluated against the
 * attempt rather than against the current config); without one, the stored payload is checked in
 * static mode exactly as before. `tasks` are never invented from the node map.
 */
export function snapshotFromStored(
  stored: StoredWorkflowFile,
  attempt?: QaAttempt,
): { snapshot: QaWorkflowSnapshot; runtimeAttached: boolean } {
  if (!stored.payload || !Array.isArray(stored.payload.nodes) || !Array.isArray(stored.payload.edges)) {
    throw new ShotgraphError('INVALID_QA_TARGET', 'not a stored workflow (missing payload.nodes / payload.edges)')
  }
  if (!attempt) {
    return { snapshot: stored.payload, runtimeAttached: false }
  }
  return {
    snapshot: { ...stored.payload, runtime: runtimeFromAttempt(attempt) },
    runtimeAttached: true,
  }
}

/** Plans against one stored workflow + attempt; the stored workflow id is used for identity. */
export function planStoredWorkflow(
  stored: StoredWorkflowFile,
  attempt: QaAttempt,
  report?: QaReport,
  options?: QaRerunPlanOptions,
): QaRerunPlan {
  const payload: QaPlanWorkflowPayload = {
    ...(stored.payload ?? { nodes: [], edges: [] }),
    ...(stored.id !== undefined ? { id: stored.id } : {}),
  }
  return planWorkflowRerun(payload, attempt, report, options)
}

/** Formats a plan for terminals: one line per node, then the rerun/reuse/blocked/skipped lists. */
export function formatRerunPlan(plan: QaRerunPlan): string {
  const lines: string[] = []
  lines.push(`Replay plan for ${plan.workflowId} (run ${plan.runId ?? '-'}, policy ${plan.reusePolicy}) — valid: ${plan.valid}`)
  for (const blocker of plan.blockers) {
    lines.push(`  BLOCKED [${blocker.code}]${blocker.nodeId ? ` (${blocker.nodeId})` : ''}: ${blocker.message}`)
  }
  for (const node of plan.nodes) {
    const codes = node.reasons.length > 0 ? node.reasons.join(', ') : 'recorded outputs reusable'
    lines.push(`  ${node.action.padEnd(7)} ${node.nodeId}  — ${codes}`)
    if (node.action === 'reuse') continue
    for (const detail of node.details) {
      if (detail.code === 'reuse-policy-never') continue
      lines.push(`      · ${detail.code}: ${detail.message}`)
    }
  }
  for (const skipped of plan.skipped) lines.push(`  skipped ${skipped} (static text node)`)
  lines.push(`Rerun (${plan.counts.rerun}): ${plan.rerun.join(', ') || '-'}`)
  lines.push(`Reuse (${plan.counts.reuse}): ${plan.reuse.join(', ') || '-'}`)
  lines.push(`Blocked (${plan.counts.blocked}): ${plan.blocked.join(', ') || '-'}`)
  lines.push(`Skipped (${plan.counts.skipped}): ${plan.skipped.join(', ') || '-'}`)
  return lines.join('\n')
}

/** Runs the deterministic gate over a stored workflow (and optional recorded attempt). */
export function gateStoredWorkflow(stored: StoredWorkflowFile, attempt?: QaAttempt): QaReport {
  return verifyStoryboardWorkflow(snapshotFromStored(stored, attempt).snapshot)
}
