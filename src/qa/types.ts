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
