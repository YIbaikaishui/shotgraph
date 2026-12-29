// Errors
export { PLOT_PARSE_FAILED, ShotgraphError } from './shared/errors'

// Ports (interfaces only in the production entry; default/Mock implementations live in `shotgraph/testing`)
export { resolveLlmPort } from './ports/types'
export type {
  LlmPort,
  MediaPort,
  MediaSegmentInput,
  MediaSegmentOutput,
  ModelSelectionPort,
  ResolvedLlmPort,
  ShotgraphPorts,
  StoredWorkflow,
  VideoProbeResult,
  WorkflowCreateResult,
  WorkflowListFilter,
  WorkflowStatus,
  WorkflowStorePort,
} from './ports/types'

// Deterministic QA gate + bounded rework loop
export * from './qa/index'

// Director work orders: review planning, injectable specialist agents, resume-safe progress
export * from './director/index'

// Runner facade + LangGraph state machines
export { createShotgraphRunner } from './runner/index'
export { buildCreateGraph } from './runner/create-graph'
export { buildPlanGraph } from './runner/plan-graph'
export { buildReferenceFixedGraph } from './runner/reference-fixed-graph'
export type { ShotgraphRunner } from './runner/types'

// Shared prompt configuration, storyboard helpers, reference tokens, materializer and schemas
export {
  DEFAULT_BRAND_NAME,
  DEFAULT_PROMPT_LOCALE,
  isEnglishPrompts,
  resolvePromptOptions,
} from './shared/prompt-options'
export type { PromptLocale, PromptOptions, ResolvedPromptOptions } from './shared/prompt-options'
export {
  DEFAULT_REFERENCE_TOKEN_LIMIT,
  PRIMARY_REFERENCE_ID,
  buildCharacterReferenceText,
  buildReferenceOrder,
  formatReferenceToken,
  getReferenceImageUrls,
  getReferencedImageUrls,
  rewritePromptRefs,
} from './shared/reference-tokens'
export type {
  BuildReferenceOrderInput,
  ReferenceTokenCharacter,
  ReferenceTokenEntry,
  RewritePromptRefsOptions,
} from './shared/reference-tokens'
export { materializeAiShortStoryboard } from './shared/materialize'
export {
  DEFAULT_REFERENCE_FIXED_TITLE_PREFIX,
  DEFAULT_SHORT_DRAMA_ASPECT_RATIO,
  DEFAULT_SHORT_DRAMA_TITLE_PREFIX,
  STORYBOARD_ASPECT_RATIOS,
  buildReferenceFixedWorkflowTitle,
  buildWorkflowTitle,
  formatMs,
  normalizeAspectRatio,
  resolveBeatType,
  resolveEmotionFallback,
} from './shared/storyboard-helpers'
export type { TitleOptions } from './shared/storyboard-helpers'
export {
  asRecord,
  asRecordArray,
  extractJsonObject,
  extractTextContent,
  getMessageText,
  normalizeError,
  toTrimmedStringArray,
} from './shared/llm-utils'
export * from './shared/schemas'

// Domain modules
export * from './short-drama/index'
export * from './reference-fixed/index'
export * from './reference-video/index'
export * from './video-inspired/index'

// Built-in multi-agent orchestrator and protocol helpers
export {
  AGENT_HIDDEN_TOOL_NAMES,
  buildAgentQuestionData,
  buildPendingHumanConfirmationRecord,
  buildToolCallEventKey,
  extractWorkflowSyncInfo,
  isWaitingForHumanConfirmation,
  normalizeAgentToolCallResult,
  safeStringify,
} from './agent/index'
export {
  BUILTIN_SUB_AGENT_ROLES,
  BUILTIN_SUPERVISOR_ROLE,
  buildArtDesignerPrompt,
  buildArtDesignerPromptEn,
  buildBuiltinAgentRoles,
  buildEditorPrompt,
  buildEditorPromptEn,
  buildSoundDesignerPrompt,
  buildSoundDesignerPromptEn,
  buildStoryPlannerPrompt,
  buildStoryPlannerPromptEn,
  buildSubAgentRoles,
  buildSupervisorPrompt,
  buildSupervisorPromptEn,
  buildSupervisorRole,
  createMultiAgentOrchestrator,
} from './agent/index'
export type { BuiltinAgentRoles } from './agent/index'
export type {
  MultiAgentOrchestrator,
  MultiAgentOrchestratorConfig,
  MultiAgentOrchestratorPorts,
  MultiAgentRoleConfig,
  MultiAgentStreamEvent,
  MultiAgentStreamInput,
} from './agent/orchestrator'

export type * from './types/index'
