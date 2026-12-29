import type { WorkflowCharacter } from '../shared/base-types'
import type {
  StoryboardBeat,
  StoryboardProject,
  StoryboardShot,
  WorkflowEdge,
  WorkflowNode,
} from '../shared/workflow-types'

/** The five hard QA gates, in evaluation order. */
export type QaRuleId =
  | 'video-outputs'
  | 'execution-status'
  | 'shot-parameters'
  | 'character-references'
  | 'compose-graph'

export type QaSeverity = 'error' | 'warning'

export type QaExecutionStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timeout'

/** Runtime evidence for one node, written back by the host after executing it. */
export interface QaNodeRuntime {
  status?: QaExecutionStatus
  /** Primary artifact URL of the node (video clip, image, audio, final export). */
  outputUrl?: string
  /** Named artifact fields, e.g. `{ output_url, video_url, audio_url }`. */
  outputs?: Record<string, string | undefined>
  error?: string
  taskId?: string
}

/** Flat task record for hosts that track execution as a task list instead of (or besides) a node map. */
export interface QaTaskRecord {
  id: string
  nodeId?: string
  status?: QaExecutionStatus | (string & {})
  error?: string
}

/**
 * Everything QA needs: the materialized workflow graph plus optional execution evidence.
 * `runtime` / `tasks` are omitted for static checks (rules 1 and 2 then report a skipped warning).
 */
export interface QaWorkflowSnapshot {
  title?: string
  description?: string
  project?: StoryboardProject
  beats?: StoryboardBeat[]
  shots?: StoryboardShot[]
  characters?: WorkflowCharacter[]
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  /** Stored workflow id; when present it must equal `attempt.workflowId`. */
  id?: string
  runtime?: Record<string, QaNodeRuntime>
  tasks?: QaTaskRecord[]
}

export interface QaIssue {
  ruleId: QaRuleId
  severity: QaSeverity
  /** Node the issue refers to; omitted for workflow-level issues. */
  nodeId?: string
  /** Shot the issue refers to, when the workflow carries `shots`. */
  shotId?: string
  /** Stable machine-readable issue code (see docs/qa-verifiers.md). */
  code: string
  message: string
  suggestion: string
}

export interface QaRuleResult {
  ruleId: QaRuleId
  title: string
  /** True when the rule produced no error-severity issue. */
  passed: boolean
  /** True when the rule could not be fully evaluated (e.g. no runtime evidence supplied). */
  skipped: boolean
  errors: number
  warnings: number
  issues: QaIssue[]
}

export interface QaReportStats {
  nodes: number
  videoNodes: number
  imageNodes: number
  audioNodes: number
  composeNodes: number
  errors: number
  warnings: number
}

export interface QaReport {
  /** True when there is at least one evaluated rule and zero error-severity issues. */
  passed: boolean
  /** 0-100 health score: 100 minus penalties per error / warning, clamped. */
  score: number
  issues: QaIssue[]
  rules: QaRuleResult[]
  stats: QaReportStats
}

export interface QaOptions {
  /** Minimum prompt length (characters) for video and image nodes. Default 12. */
  minPromptLength?: number
  /** Maximum prompt length (characters) for video and image nodes. Default 4000. */
  maxPromptLength?: number
  /** Minimum shot duration in seconds. Default 1. */
  minShotDurationSeconds?: number
  /** Maximum shot duration in seconds. Default 15. */
  maxShotDurationSeconds?: number
  /** Allowed aspect ratios. Default: 16:9, 9:16, 1:1, 4:3, 3:4, 21:9. */
  allowedAspectRatios?: string[]
  /** Character-reference budget per shot (character cards injected into `image_urls`). Default 2. */
  maxCharacterReferences?: number
  /** Force compose validation on/off. Default: required when there is more than one video node. */
  requireCompose?: boolean
  /** Custom output URL accessibility check. Default: any `scheme://`, `data:` or absolute path without `{{...}}`. */
  validateOutputUrl?: (url: string, node: WorkflowNode) => boolean
  /** Score deducted per error issue. Default 20. */
  errorPenalty?: number
  /** Score deducted per warning issue. Default 5. */
  warningPenalty?: number
}

/** How a caller may choose to reuse recorded node outputs while planning a rerun. */
export type QaReusePolicy = 'never' | 'same-inputs'

/** Named artifacts a recorded node may expose. The primary one follows `pickRuntimeOutputUrl` order. */
export type QaAttemptOutputField =
  | 'output_url'
  | 'video_url'
  | 'audio_url'
  | 'image_url'
  | 'url'

/**
 * A host-supplied record of one workflow execution. This planner does not persist attempts:
 * `fingerprint` is evidence from that attempt only and is never filled in from the current config.
 */
export interface QaAttempt {
  runId: string
  /** Must equal `payload.id` (the stored workflow id) or, when the payload has none, name the planned workflow. */
  workflowId: string
  /** Step number scopes reuse for a whole-workflow run: another attempt number with the same input is a different attempt. A local retry keeps it. */
  attemptNumber?: number
  /** Recorded node evidence keyed by node id; a missing entry is never backfilled. */
  nodes: Record<string, QaNodeRuntime & { fingerprint?: string; inputs?: Record<string, string> }>
}

/**
 * One node's settled evidence after it was (re-)executed inside an attempt: the runtime entry
 * plus the fingerprint computed for that attempt's number and the artifact URLs it consumed.
 */
export interface QaNodeRetry {
  nodeId: string
  evidence: QaAttempt['nodes'][string]
}

/**
 * The evidence one applied plan contributed to an attempt that stays in place: only the nodes the
 * plan re-executed appear in `nodes`; every other recorded entry is inherited verbatim. Recorded
 * failures that this plan replaced are named in `supersedes` (as `<nodeId>:failed`) so replacing a
 * failure is always explicit. `resetNodes: true` drops inherited entries — for a restructured
 * attempt, start a new `QaAttempt` (new attempt number) instead.
 */
export interface QaAttemptRetry {
  runId: string
  workflowId: string
  attemptNumber?: number
  nodes: QaAttempt['nodes']
  supersedes?: string[]
  resetNodes?: boolean
}

export type QaRerunReason =
  | 'reuse-policy-never'
  | 'status-not-succeeded'
  | 'output-missing'
  | 'input-changed'
  | 'runtime-missing'
  | 'fingerprint-missing'
  | 'attempt-mismatch'
  | 'attempt-invalid'
  | 'qa-error'
  | 'qa-ambiguous-error'
  | 'upstream-rerun'
  | 'upstream-blocked'
  | 'invalid-reference'
  | 'dependency-cycle'
  | 'reference-missing'
  | 'compose-inputs-missing'

export interface QaRerunReasonDetail {
  code: QaRerunReason
  message: string
  /** The node, attempt reason, or referenced input this reason points at, when there is one. */
  nodeId?: string
}

export type QaRerunNodeAction = 'reuse' | 'rerun' | 'blocked'

export interface QaRerunNodePlan {
  nodeId: string
  nodeType: WorkflowNode['type']
  action: QaRerunNodeAction
  reasons: QaRerunReason[]
  /** Human-readable evidence for every reason, e.g. the recorded attempt it was compared against. */
  details: QaRerunReasonDetail[]
  /** Fingerprint of the current graph inputs (present for executable nodes). */
  fingerprint?: string
  /** Fingerprint recorded in the supplied attempt, when one exists. */
  recordedFingerprint?: string
}

export interface QaRerunPlan {
  runId?: string
  workflowId: string
  /** `same-inputs` by default; `never` never reuses, even when history matches. */
  reusePolicy: QaReusePolicy
  /** True unless the graph has a blocking structural or report problem. */
  valid: boolean
  /** Workflow-level problems: identity mismatch, invalid graph, unattributable QA error. */
  blockers: QaRerunReasonDetail[]
  /** Executable node ids to execute, in payload node order. */
  rerun: string[]
  /** Executable node ids whose recorded outputs may be kept, in payload node order. */
  reuse: string[]
  /** Executable node ids that must not run until a blocker is fixed, in payload node order. */
  blocked: string[]
  /** Static `text` nodes: neither executed nor reused. */
  skipped: string[]
  nodes: QaRerunNodePlan[]
  counts: { nodes: number; rerun: number; reuse: number; blocked: number; skipped: number }
}

export interface QaRerunPlanOptions {
  /** Default `'same-inputs'`; `'never'` forces a fresh execution of every executable node. */
  reusePolicy?: QaReusePolicy
}

/** A graph node plus the id a stored workflow is known by. */
export interface QaPlanWorkflowPayload extends QaWorkflowSnapshot {
  id?: string
}
