/**
 * Agent protocol helpers: workflow sync extraction, tool result normalisation,
 * human-confirmation records and safe serialisation.
 */
import { describe, expect, it } from 'vitest'

import {
  AGENT_HIDDEN_TOOL_NAMES,
  buildAgentQuestionData,
  buildPendingHumanConfirmationRecord,
  buildToolCallEventKey,
  extractWorkflowSyncInfo,
  isWaitingForHumanConfirmation,
  normalizeAgentToolCallResult,
  safeStringify,
} from '../src/agent/helpers'
import { extractSubAgentWorkflowId } from '../src/agent/orchestrator/orchestrator'

function fakeMessage(type: 'human' | 'tool', name?: string, content?: string) {
  return {
    _getType: () => type,
    ...(name ? { name } : {}),
    ...(content !== undefined ? { content } : {}),
  }
}

describe('extractSubAgentWorkflowId', () => {
  it('只回传本轮最近一次工作流变更的 ID', () => {
    const messages = [
      fakeMessage('human'),
      fakeMessage('tool', 'create_workflow', JSON.stringify({ createdWorkflowId: 'wf-old' })),
      fakeMessage('human'),
      fakeMessage('tool', 'create_workflow', JSON.stringify({ createdWorkflowId: 'wf-new' })),
      fakeMessage('tool', 'update_project_plan', JSON.stringify({ workflowId: 'wf-latest' })),
    ]

    expect(extractSubAgentWorkflowId(messages)).toBe('wf-latest')
  })

  it('本轮没有工作流变更时不复用历史工作流 ID', () => {
    const messages = [
      fakeMessage('human'),
      fakeMessage('tool', 'create_workflow', JSON.stringify({ createdWorkflowId: 'wf-old' })),
      fakeMessage('human'),
      fakeMessage('tool', 'get_workflow', JSON.stringify({ workflowId: 'wf-old' })),
    ]

    expect(extractSubAgentWorkflowId(messages)).toBeUndefined()
  })
})

describe('AGENT_HIDDEN_TOOL_NAMES', () => {
  it('隐藏需要人类介入的工具', () => {
    expect(AGENT_HIDDEN_TOOL_NAMES.has('ask_human')).toBe(true)
    expect(AGENT_HIDDEN_TOOL_NAMES.has('get_pending_answer')).toBe(true)
  })

  it('不隐藏普通工具', () => {
    expect(AGENT_HIDDEN_TOOL_NAMES.has('create_workflow')).toBe(false)
  })
})

describe('safeStringify', () => {
  it('序列化普通对象', () => {
    expect(safeStringify({ a: 1 })).toBe('{"a":1}')
  })

  it('循环引用时退化为 String() 而不抛错', () => {
    const circular: Record<string, unknown> = { name: 'loop' }
    circular.self = circular
    expect(typeof safeStringify(circular)).toBe('string')
    expect(safeStringify(circular).length).toBeGreaterThan(0)
  })

  it('undefined 序列化失败时退化为字符串', () => {
    expect(safeStringify(undefined)).toBe('undefined')
  })
})

describe('buildToolCallEventKey', () => {
  it('带 toolCallId 时用于区分同一工具的多次调用', () => {
    expect(buildToolCallEventKey('create_workflow', 'call-1')).toBe('call-1:create_workflow')
  })

  it('缺少 toolCallId 时回退到固定占位', () => {
    expect(buildToolCallEventKey('create_workflow')).toBe('no-id:create_workflow')
    expect(buildToolCallEventKey('create_workflow', null)).toBe('no-id:create_workflow')
  })
})

describe('extractWorkflowSyncInfo', () => {
  it('create_workflow 直接返回 workflowId', () => {
    const info = extractWorkflowSyncInfo('create_workflow', { workflowId: 'wf-1' })
    expect(info.createdWorkflowId).toBe('wf-1')
    expect(info.workflowId).toBe('wf-1')
  })

  it('非创建工具不会把 workflowId 当成新建工作流', () => {
    const info = extractWorkflowSyncInfo('update_story_shots', { workflowId: 'wf-9' })
    expect(info.createdWorkflowId).toBeUndefined()
    expect(info.workflowId).toBe('wf-9')
  })

  it('支持从 data 里读 updatedWorkflowId', () => {
    const info = extractWorkflowSyncInfo('update_workflow', {
      workflowId: 'wf-2',
      data: { updatedWorkflowId: 'wf-2' },
    })
    expect(info.updatedWorkflowId).toBe('wf-2')
  })

  it('非对象输入返回空信息而不抛错', () => {
    const info = extractWorkflowSyncInfo('create_workflow', null)
    expect(info.workflowId).toBeUndefined()
    expect(info.createdWorkflowId).toBeUndefined()
  })
})

describe('normalizeAgentToolCallResult', () => {
  it('success 为 false 时标记失败', () => {
    const result = normalizeAgentToolCallResult('some_tool', { success: false, error: 'boom' })
    expect(result.success).toBe(false)
    expect(result.error).toBe('boom')
  })

  it('未显式声明 success 时视为成功', () => {
    const result = normalizeAgentToolCallResult('some_tool', { message: 'ok' })
    expect(result.success).toBe(true)
    expect(result.message).toBe('ok')
  })

  it('非 record 结果原样透传到 data', () => {
    const result = normalizeAgentToolCallResult('some_tool', 'plain-text')
    expect(result.success).toBe(true)
    expect(result.data).toBe('plain-text')
  })
})

describe('isWaitingForHumanConfirmation', () => {
  it('waitingForAnswer 为 true 时判定为等待人类', () => {
    expect(isWaitingForHumanConfirmation({ waitingForAnswer: true })).toBe(true)
  })

  it('其余情况都不算等待人类', () => {
    expect(isWaitingForHumanConfirmation({ waitingForAnswer: false })).toBe(false)
    expect(isWaitingForHumanConfirmation({})).toBe(false)
    expect(isWaitingForHumanConfirmation(null)).toBe(false)
  })
})

describe('buildAgentQuestionData', () => {
  it('缺少 questionId 或 question 时返回 null', () => {
    expect(buildAgentQuestionData({ question: '确认吗？' })).toBeNull()
    expect(buildAgentQuestionData({ questionId: 'q-1' })).toBeNull()
    expect(buildAgentQuestionData(null)).toBeNull()
  })

  it('补全默认 step 与 timeout', () => {
    const data = buildAgentQuestionData({ questionId: 'q-1', question: '确认吗？' })
    expect(data?.step).toBe('待确认项')
    expect(data?.timeoutSeconds).toBe(300)
  })

  it('有选项时推断为选择题', () => {
    const data = buildAgentQuestionData({
      questionId: 'q-2',
      question: '选一个',
      options: [{ label: 'A', value: 'a' }],
    })
    expect(data?.questionType).toBe('choice')
    expect(data?.options?.length).toBe(1)
  })

  it('无选项时推断为文本题', () => {
    const data = buildAgentQuestionData({ questionId: 'q-3', question: '说说看' })
    expect(data?.questionType).toBe('text')
  })
})

describe('buildPendingHumanConfirmationRecord', () => {
  it('默认状态为 pending 并透传覆盖字段', () => {
    const questionData = buildAgentQuestionData({
      questionId: 'q-4',
      question: '确认吗？',
      step: '方案确认',
    })
    expect(questionData).toBeTruthy()
    if (!questionData) return

    const record = buildPendingHumanConfirmationRecord(questionData)
    expect(record.status).toBe('pending')
    expect(record.questionId).toBe('q-4')

    const answered = buildPendingHumanConfirmationRecord(questionData, {
      status: 'answered',
      answer: 'yes',
    })
    expect(answered.status).toBe('answered')
    expect(answered.answer).toBe('yes')
  })
})
