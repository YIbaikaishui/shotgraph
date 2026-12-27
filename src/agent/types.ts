export type AgentQuestionType = 'choice' | 'text' | 'confirm'
export type AgentQuestionOption = {
  label: string
  value: string
}
export type AgentAnsweredBy = 'user' | 'timeout_default'

export type StoryboardStageId =
  | 'story'
  | 'character'
  | 'beats'
  | 'workflow'
  | 'execution'

export type StoryboardAssistantMode = 'proposal' | 'apply'

export type StoryboardChangedObject =
  | 'project'
  | 'characters'
  | 'beats'
  | 'shots'
  | 'nodes'
  | 'references'

export interface StoryboardStageOutcome {
  stage: StoryboardStageId
  mode: StoryboardAssistantMode
  summary: string
  applied: boolean
  changedObjects: StoryboardChangedObject[]
  workflowId?: string
}

export interface AgentWorkflowSnapshot {
  id: string
  userId?: string
  title: string
  status: string
  definition: Record<string, unknown>
  runtime?: unknown
  errorMessage?: string | null
  outputUrl?: string | null
  cost?: number
  createdAt: string
  updatedAt: string
  startedAt?: string | null
  finishedAt?: string | null
  messages?: unknown[]
  accessMode?: 'owner' | 'shared'
}

export interface AgentToolRoleSummary {
  roleKey: string
  name: string
  description: string
  capabilities?: string[]
}

export interface AgentToolCallResult {
  success: boolean
  error?: string
  display?: string
  data?: unknown
  message?: string
  roleKey?: string
  roleName?: string
  taskDescription?: string
  result?: string
  planId?: string
  taskCount?: number
  status?: string
  completedCount?: number
  failedCount?: number
  waitingForAnswer?: boolean
  proposal?: string
  questionId?: string
  step?: string
  question?: string
  questionType?: AgentQuestionType
  options?: AgentQuestionOption[]
  timeoutSeconds?: number
  allowAutoAnswerOnTimeout?: boolean
  defaultSelectedOption?: string
  createdWorkflowId?: string
  updatedWorkflowId?: string
  workflowId?: string
  workflowSnapshot?: AgentWorkflowSnapshot
  roles?: AgentToolRoleSummary[]
}

export type AgentToolResult = AgentToolCallResult

export interface AgentQuestionData {
  questionId: string
  step: string
  question: string
  questionType: AgentQuestionType
  options?: AgentQuestionOption[]
  context?: Record<string, unknown>
  timeoutSeconds: number
  allowAutoAnswerOnTimeout?: boolean
  defaultSelectedOption?: string
}

export type PendingHumanConfirmationStatus =
  | 'pending'
  | 'answered'
  | 'timeout'
  | 'timeout_default'

export type PendingHumanConfirmationResumeStatus =
  | 'resuming'
  | 'tool_start'
  | 'tool_end'
  | 'completed'
  | 'failed'

export interface PendingHumanConfirmationRecord {
  questionId?: string
  step?: string
  question: string
  questionType?: AgentQuestionType
  options?: AgentQuestionOption[]
  status?: PendingHumanConfirmationStatus
  answer?: string
  selectedOption?: string
  answeredBy?: AgentAnsweredBy
  resolvedAt?: string
  resumeStatus?: PendingHumanConfirmationResumeStatus
  resumeTool?: string
  resumeMessage?: string
  resumeError?: string
}

export interface AgentHistoryToolResult {
  tool: string
  result: AgentToolCallResult
}

export interface AgentHistoryMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  name?: string
  toolResults?: AgentHistoryToolResult[]
}

export type AgentChatHistoryItem = AgentHistoryMessage

export type AgentChatStreamEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'content_delta'; content: string }
  | { type: 'tool_call_start'; tool: string; toolCallId?: string; message?: string }
  | { type: 'tool_call_end'; tool: string; toolCallId?: string; result: AgentToolCallResult }
  | { type: 'team_member'; memberId: string; memberName: string; avatar: string }
  | { type: 'stage_result'; stageResult: StoryboardStageOutcome }
  | { type: 'done' }
  | { type: 'error'; message: string }

export interface AgentQuestionAnsweredEvent {
  questionId: string
  answer: string
  selectedOption: string | null
  answeredBy?: AgentAnsweredBy
}

export interface AgentQuestionTimeoutEvent {
  questionId: string
}

export interface AgentResumingEvent {
  questionId: string
  userId: string
  projectId?: string
  workflowId?: string
  message?: string
}

export interface AgentToolStartEvent {
  questionId: string
  userId: string
  projectId?: string
  workflowId?: string
  tool: string
  toolCallId?: string
  message?: string
}

export interface AgentToolEndEvent {
  questionId: string
  userId: string
  projectId?: string
  workflowId?: string
  tool: string
  toolCallId?: string
  result: AgentToolCallResult
  workflowSnapshot?: AgentWorkflowSnapshot
}

export interface AgentCompletedEvent {
  questionId: string
  userId: string
  projectId?: string
  workflowId?: string
  workflowSnapshot?: AgentWorkflowSnapshot
  content: string
  toolResults: Array<{ tool: string; result: AgentToolCallResult }>
  stageOutcome?: StoryboardStageOutcome
}

export interface AgentFailedEvent {
  questionId: string
  userId: string
  projectId?: string
  workflowId?: string
  error: string
}

export type AgentQuestionStreamEvent =
  | { type: 'connected'; data: { userId: string; connectionId: string } }
  | { type: 'heartbeat'; data: { timestamp: number } }
  | { type: 'question.created'; data: AgentQuestionData }
  | { type: 'question.answered'; data: AgentQuestionAnsweredEvent }
  | { type: 'question.timeout'; data: AgentQuestionTimeoutEvent }
  | { type: 'agent.resuming'; data: AgentResumingEvent }
  | { type: 'agent.tool_start'; data: AgentToolStartEvent }
  | { type: 'agent.tool_end'; data: AgentToolEndEvent }
  | { type: 'agent.completed'; data: AgentCompletedEvent }
  | { type: 'agent.failed'; data: AgentFailedEvent }

export interface WorkflowSyncInfo {
  workflowId?: string
  createdWorkflowId?: string
  updatedWorkflowId?: string
  workflowSnapshot?: AgentWorkflowSnapshot
}
