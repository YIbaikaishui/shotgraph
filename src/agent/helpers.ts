import type {
  AgentQuestionData,
  AgentQuestionOption,
  AgentToolCallResult,
  AgentToolRoleSummary,
  AgentWorkflowSnapshot,
  PendingHumanConfirmationRecord,
  WorkflowSyncInfo,
} from './types'

const UPDATE_WORKFLOW_TOOL_NAMES = new Set([
  'update_workflow',
  'update_project_plan',
  'rebuild_workflow_from_plan',
])

export const AGENT_HIDDEN_TOOL_NAMES = new Set([
  'ask_human',
  'get_pending_answer',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function readNullableString(record: Record<string, unknown>, key: string): string | null | undefined {
  const value = record[key]
  if (value === null) {
    return null
  }

  return typeof value === 'string' ? value : undefined
}

function readBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  return typeof value === 'boolean' ? value : undefined
}

function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' ? value : undefined
}

function readOptions(record: Record<string, unknown>, key: string): AgentQuestionOption[] | undefined {
  const value = record[key]
  if (!Array.isArray(value)) {
    return undefined
  }

  const options = value
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .map((item) => {
      const label = readString(item, 'label')
      const optionValue = readString(item, 'value')
      if (!label || !optionValue) {
        return null
      }

      return {
        label,
        value: optionValue,
      }
    })
    .filter((item): item is AgentQuestionOption => !!item)

  return options.length > 0 ? options : undefined
}

function readRoles(record: Record<string, unknown>, key: string): AgentToolRoleSummary[] | undefined {
  const value = record[key]
  if (!Array.isArray(value)) {
    return undefined
  }

  const roles = value
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .map((item): AgentToolRoleSummary | null => {
      const roleKey = readString(item, 'roleKey')
      const name = readString(item, 'name')
      const description = readString(item, 'description')
      if (!roleKey || !name || !description) {
        return null
      }

      const capabilities = Array.isArray(item.capabilities)
        ? item.capabilities.filter((capability): capability is string => typeof capability === 'string')
        : undefined

      return {
        roleKey,
        name,
        description,
        capabilities,
      }
    })
    .filter((item): item is AgentToolRoleSummary => item !== null)

  return roles.length > 0 ? roles : undefined
}

function parseWorkflowSnapshot(value: unknown): AgentWorkflowSnapshot | undefined {
  if (!isRecord(value)) {
    return undefined
  }

  const id = readString(value, 'id')
  const title = readString(value, 'title')
  const status = readString(value, 'status')
  const definition = value.definition
  const createdAt = readString(value, 'createdAt')
  const updatedAt = readString(value, 'updatedAt')

  if (!id || !title || !status || !isRecord(definition) || !createdAt || !updatedAt) {
    return undefined
  }

  return {
    id,
    userId: readString(value, 'userId'),
    title,
    status,
    definition,
    runtime: value.runtime,
    errorMessage: readNullableString(value, 'errorMessage'),
    outputUrl: readNullableString(value, 'outputUrl'),
    cost: readNumber(value, 'cost'),
    createdAt,
    updatedAt,
    startedAt: readNullableString(value, 'startedAt'),
    finishedAt: readNullableString(value, 'finishedAt'),
    messages: Array.isArray(value.messages) ? value.messages : undefined,
    accessMode: value.accessMode === 'shared' ? 'shared' : value.accessMode === 'owner' ? 'owner' : undefined,
  }
}

function extractWorkflowIdFromRecord(record: Record<string, unknown>): string | undefined {
  const directWorkflowId = readString(record, 'workflowId')
  if (directWorkflowId) {
    return directWorkflowId
  }

  const data = record.data
  if (isRecord(data)) {
    const id = readString(data, 'id')
    if (id) {
      return id
    }

    const createdWorkflowId = readString(data, 'createdWorkflowId')
    if (createdWorkflowId) {
      return createdWorkflowId
    }

    const updatedWorkflowId = readString(data, 'updatedWorkflowId')
    if (updatedWorkflowId) {
      return updatedWorkflowId
    }

    const workflowId = readString(data, 'workflowId')
    if (workflowId) {
      return workflowId
    }
  }

  const workflow = record.workflow
  if (isRecord(workflow)) {
    const workflowId = readString(workflow, 'id')
    if (workflowId) {
      return workflowId
    }
  }

  return undefined
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

export function buildToolCallEventKey(tool: string, toolCallId?: string | null): string {
  return `${toolCallId ?? 'no-id'}:${tool}`
}

export function extractWorkflowSyncInfo(toolName: string, result: unknown): WorkflowSyncInfo {
  const record = isRecord(result) ? result : {}
  const workflowSnapshot = parseWorkflowSnapshot(record.workflowSnapshot)
  const workflowId = extractWorkflowIdFromRecord(record)
  const explicitCreatedWorkflowId = readString(record, 'createdWorkflowId')
  const explicitUpdatedWorkflowId = readString(record, 'updatedWorkflowId')
  const data = isRecord(record.data) ? record.data : undefined

  const createdWorkflowId = explicitCreatedWorkflowId
    ?? (toolName === 'create_workflow'
      ? workflowId
      : readString(data ?? {}, 'createdWorkflowId'))

  const updatedWorkflowId = explicitUpdatedWorkflowId
    ?? (toolName === 'delegate_task'
      ? readString(data ?? {}, 'updatedWorkflowId')
      : UPDATE_WORKFLOW_TOOL_NAMES.has(toolName)
        ? readString(data ?? {}, 'updatedWorkflowId') ?? workflowId
        : undefined)

  const effectiveWorkflowId = workflowId
    ?? createdWorkflowId
    ?? updatedWorkflowId
    ?? workflowSnapshot?.id

  return {
    workflowId: effectiveWorkflowId,
    createdWorkflowId,
    updatedWorkflowId,
    workflowSnapshot,
  }
}

export function normalizeAgentToolCallResult(
  toolName: string,
  result: unknown,
): AgentToolCallResult {
  if (!isRecord(result)) {
    return {
      success: true,
      data: result,
    }
  }

  const workflowInfo = extractWorkflowSyncInfo(toolName, result)

  return {
    success: result.success !== false,
    error: readString(result, 'error'),
    display: readString(result, 'display'),
    data: result.data,
    message: readString(result, 'message'),
    roleKey: readString(result, 'roleKey'),
    roleName: readString(result, 'roleName'),
    taskDescription: readString(result, 'taskDescription'),
    result: readString(result, 'result'),
    planId: readString(result, 'planId'),
    taskCount: readNumber(result, 'taskCount'),
    status: readString(result, 'status'),
    completedCount: readNumber(result, 'completedCount'),
    failedCount: readNumber(result, 'failedCount'),
    waitingForAnswer: readBoolean(result, 'waitingForAnswer'),
    proposal: readString(result, 'proposal'),
    questionId: readString(result, 'questionId'),
    step: readString(result, 'step'),
    question: readString(result, 'question'),
    questionType: readString(result, 'questionType') as AgentToolCallResult['questionType'],
    options: readOptions(result, 'options'),
    timeoutSeconds: readNumber(result, 'timeoutSeconds'),
    allowAutoAnswerOnTimeout: readBoolean(result, 'allowAutoAnswerOnTimeout'),
    defaultSelectedOption: readString(result, 'defaultSelectedOption'),
    createdWorkflowId: workflowInfo.createdWorkflowId,
    updatedWorkflowId: workflowInfo.updatedWorkflowId,
    workflowId: workflowInfo.workflowId,
    workflowSnapshot: workflowInfo.workflowSnapshot,
    roles: readRoles(result, 'roles'),
  }
}

export function isWaitingForHumanConfirmation(result: Pick<AgentToolCallResult, 'waitingForAnswer'> | unknown): boolean {
  if (!isRecord(result)) {
    return false
  }

  return result.waitingForAnswer === true
}

export function buildAgentQuestionData(source: unknown): AgentQuestionData | null {
  if (!isRecord(source)) {
    return null
  }

  const questionId = readString(source, 'questionId')
  const question = readString(source, 'question')
  if (!questionId || !question) {
    return null
  }

  const options = readOptions(source, 'options')
  const questionType = (readString(source, 'questionType') as AgentQuestionData['questionType'] | undefined)
    ?? (options && options.length > 0 ? 'choice' : 'text')
  const context = isRecord(source.context) ? source.context : undefined

  const questionData: AgentQuestionData = {
    questionId,
    step: readString(source, 'step') ?? '待确认项',
    question,
    questionType,
    options,
    timeoutSeconds: readNumber(source, 'timeoutSeconds') ?? 300,
    allowAutoAnswerOnTimeout: readBoolean(source, 'allowAutoAnswerOnTimeout'),
    defaultSelectedOption: readString(source, 'defaultSelectedOption'),
  }

  if (context) {
    questionData.context = context
  }

  return questionData
}

export function buildPendingHumanConfirmationRecord(
  questionData: AgentQuestionData,
  updates: Partial<PendingHumanConfirmationRecord> = {},
): PendingHumanConfirmationRecord {
  return {
    questionId: questionData.questionId,
    step: questionData.step,
    question: questionData.question,
    questionType: questionData.questionType,
    options: questionData.options,
    status: 'pending',
    ...updates,
  }
}
