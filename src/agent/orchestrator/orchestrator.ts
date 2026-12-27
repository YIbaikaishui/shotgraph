import { HumanMessage, type BaseMessage } from '@langchain/core/messages'
import { tool, type StructuredToolInterface } from '@langchain/core/tools'
import { createReactAgent } from '@langchain/langgraph/prebuilt'
import { z } from 'zod'
import { extractWorkflowSyncInfo } from '../helpers'
import type {
  MultiAgentOrchestrator,
  MultiAgentOrchestratorConfig,
  MultiAgentRoleConfig,
  MultiAgentStreamEvent,
} from './types'

const MAX_PARALLEL_AGENTS = 3

interface AgentGraphStateChunk {
  messages?: unknown[]
}

type AgentGraphStreamChunk =
  | ['messages', [unknown, Record<string, unknown>]]
  | ['values', AgentGraphStateChunk]

export function createMultiAgentOrchestrator(
  config: MultiAgentOrchestratorConfig,
): MultiAgentOrchestrator {
  const maxParallelAgents = Math.min(config.maxParallelAgents ?? MAX_PARALLEL_AGENTS, MAX_PARALLEL_AGENTS)
  const activeSubAgents = config.subAgents.slice(0, maxParallelAgents)
  const checkpointer = config.checkpointer
  const threadId = config.threadId
  const callbacks = config.callbacks

  // 只有同时具备 checkpointer 与 threadId 才构成可跨轮恢复的持久化；
  // 缺 threadId 时无法定位上一轮状态，退化为一次性运行（不注入 configurable）。
  const persistenceEnabled = !!checkpointer && !!threadId

  return {
    async *stream(input) {
      const llm = config.ports.createLlm(input.llmModel)
      if (!llm) {
        yield { type: 'error', message: 'AI 服务未配置，请检查环境变量' }
        return
      }

      const subAgentTools: StructuredToolInterface[] = []
      const subAgentUsedTools = new Map<string, string[]>()
      const subAgentWorkflowIds = new Map<string, string>()
      const startedToolCalls = new Set<string>()
      const finishedToolCalls = new Set<string>()
      const activeSubAgentRoles = new Map(activeSubAgents.map(role => [role.roleKey, role]))

      for (const role of activeSubAgents) {
        const roleTools = await config.ports.buildTools(role.roleKey, role.allowedTools)
        const roleAgentLlm = role.llmModelId ? (config.ports.createLlm(role.llmModelId) ?? llm) : llm
        const subAgent = createReactAgent({
          llm: roleAgentLlm,
          tools: roleTools,
          prompt: role.systemPromptTemplate,
          ...(checkpointer ? { checkpointSaver: checkpointer } : {}),
        })

        const subAgentTool = tool(
          async ({ request }) => {
            const invokeConfig = {
              ...(persistenceEnabled ? { configurable: { thread_id: `${threadId}_${role.roleKey}` } } : {}),
              ...(callbacks ? { callbacks } : {}),
            }
            const result = await subAgent.invoke(
              { messages: [new HumanMessage(request)] },
              Object.keys(invokeConfig).length > 0 ? invokeConfig : undefined,
            )
            const usedTools = result.messages
              .map((message) => extractToolCalls(message))
              .flat()
              .map(getToolCallName)
              .filter((name): name is string => !!name)
            subAgentUsedTools.set(role.roleKey, usedTools)
            const workflowId = extractSubAgentWorkflowId(result.messages)
            if (workflowId) {
              subAgentWorkflowIds.set(role.roleKey, workflowId)
            }
            const lastMessage = result.messages[result.messages.length - 1]
            return extractMessageText(getMessageContent(lastMessage)) || '任务执行完成，无输出内容'
          },
          {
            name: `agent_${role.roleKey}`,
            description: role.description,
            schema: z.object({ request: z.string() }),
          },
        )

        subAgentTools.push(subAgentTool)
      }

      const supervisorTools = await config.ports.buildTools(
        config.supervisor.roleKey,
        config.supervisor.allowedTools,
      )

      const supervisorLlm = config.supervisor.llmModelId
        ? (config.ports.createLlm(config.supervisor.llmModelId) ?? llm)
        : llm

      const supervisor = createReactAgent({
        llm: supervisorLlm,
        tools: [...subAgentTools, ...supervisorTools],
        prompt: config.supervisor.systemPromptTemplate,
        ...(checkpointer ? { checkpointSaver: checkpointer } : {}),
      })

      const streamConfig: Record<string, unknown> = { streamMode: ['messages', 'values'] as const }
      if (persistenceEnabled) {
        streamConfig.configurable = { thread_id: threadId }
      }
      if (callbacks) {
        streamConfig.callbacks = callbacks
      }

      const stream = await supervisor.stream(
        { messages: input.messages },
        streamConfig,
      )

      let lastAIMessageContent = ''

      try {
        for await (const chunk of stream as AsyncIterable<AgentGraphStreamChunk>) {
          const [streamMode, payload] = chunk
          if (streamMode === 'messages') {
            const [messageChunk] = payload
            if (getMessageType(messageChunk) !== 'ai') {
              continue
            }

            const delta = extractMessageText(getMessageContent(messageChunk))
            if (!delta) {
              continue
            }

            lastAIMessageContent += delta
            yield { type: 'content_delta', content: delta }
            continue
          }

          const lastMessage = payload.messages?.[payload.messages.length - 1]
          if (!lastMessage) {
            continue
          }

          const currentContent = extractMessageText(getMessageContent(lastMessage))
          if (getMessageType(lastMessage) === 'ai' && currentContent.length > lastAIMessageContent.length) {
            const delta = currentContent.slice(lastAIMessageContent.length)
            if (delta) {
              yield { type: 'content_delta', content: delta }
            }
          }
          lastAIMessageContent = currentContent

          const toolCalls = extractToolCalls(lastMessage)
          for (const toolCall of toolCalls) {
            const toolName = getToolCallName(toolCall)
            const toolCallId = getToolCallId(toolCall)
            if (!toolName) {
              continue
            }

            const dedupeKey = `${toolCallId ?? 'no-id'}:${toolName}`
            if (!startedToolCalls.has(dedupeKey)) {
              startedToolCalls.add(dedupeKey)
              yield {
                type: 'tool_call_start',
                tool: toolName,
                toolCallId: toolCallId ?? undefined,
              }

              const subAgentRole = resolveSubAgentRole(toolName, activeSubAgentRoles)
              if (subAgentRole) {
                yield {
                  type: 'sub_agent_start',
                  roleKey: subAgentRole.roleKey,
                  roleName: subAgentRole.name,
                  avatar: subAgentRole.avatar ?? '',
                  task: extractToolCallRequest(toolCall) || undefined,
                }
              }
            }
          }

          if (getMessageType(lastMessage) !== 'tool') {
            continue
          }

          const toolMessage = lastMessage as Record<string, unknown>
          const toolName = typeof toolMessage.name === 'string' ? toolMessage.name : 'unknown'
          const toolCallId = typeof toolMessage.tool_call_id === 'string' ? toolMessage.tool_call_id : undefined
          const finishKey = `${toolCallId ?? 'no-id'}:${toolName}`
          if (!finishedToolCalls.has(finishKey)) {
            finishedToolCalls.add(finishKey)
            const result = toolName.startsWith('agent_')
              ? parseSubAgentToolResult(toolMessage.content)
              : parseToolResult(toolMessage.content)
            const subAgentRole = resolveSubAgentRole(toolName, activeSubAgentRoles)
            const subAgentWorkflowId = subAgentRole
              ? subAgentWorkflowIds.get(subAgentRole.roleKey)
              : undefined
            yield {
              type: 'tool_call_end',
              tool: toolName,
              toolCallId: toolCallId ?? undefined,
              result,
              workflowId: subAgentWorkflowId,
            }


            if (subAgentRole) {
              yield {
                type: 'sub_agent_end',
                roleKey: subAgentRole.roleKey,
                roleName: subAgentRole.name,
                result: stringifySubAgentResult(result),
                tools: subAgentUsedTools.get(subAgentRole.roleKey) ?? [],
                workflowId: subAgentWorkflowIds.get(subAgentRole.roleKey),
              }
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'AI 服务暂时不可用，请稍后重试'
        yield { type: 'error', message }
        return
      }

      yield { type: 'done' }
    },
  }
}

function parseToolResult(content: unknown): unknown {
  if (typeof content !== 'string') {
    return { data: content }
  }

  try {
    return JSON.parse(content)
  } catch {
    return { error: content }
  }
}

/** 只从本轮子 Agent 执行中提取最近一次有效的工作流变更 ID。 */
export function extractSubAgentWorkflowId(messages: unknown[]): string | undefined {
  let currentTurnStart = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (getMessageType(messages[index]) === 'human') {
      currentTurnStart = index + 1
      break
    }
  }

  if (currentTurnStart < 0) {
    return undefined
  }

  const workflowMutationTools = new Set([
    'create_workflow',
    'update_workflow',
    'update_project_plan',
    'rebuild_workflow_from_plan',
  ])

  for (let index = messages.length - 1; index >= currentTurnStart; index -= 1) {
    const message = messages[index]
    if (getMessageType(message) !== 'tool') {
      continue
    }

    const toolMessage = message as Record<string, unknown>
    const toolName = typeof toolMessage.name === 'string' ? toolMessage.name : ''
    if (!workflowMutationTools.has(toolName)) {
      continue
    }

    const workflowInfo = extractWorkflowSyncInfo(toolName, parseToolResult(toolMessage.content))
    const workflowId = workflowInfo.createdWorkflowId
      ?? workflowInfo.updatedWorkflowId
      ?? workflowInfo.workflowId
    if (workflowId) {
      return workflowId
    }
  }

  return undefined
}

function parseSubAgentToolResult(content: unknown): unknown {
  if (typeof content === 'string' && content.trim()) {
    return content
  }

  return parseToolResult(content)
}

function getMessageType(message: unknown): string | null {
  if (!message || typeof message !== 'object') {
    return null
  }

  const getType = (message as Record<string, unknown>)._getType
  if (typeof getType !== 'function') {
    return null
  }

  const type = getType.call(message)
  return typeof type === 'string' ? type : null
}

function getMessageContent(message: unknown): unknown {
  if (!message || typeof message !== 'object') {
    return null
  }

  return (message as Record<string, unknown>).content
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => extractContentPartText(item))
      .filter((item): item is string => !!item)
      .join('')
  }

  return extractContentPartText(content) ?? ''
}

function extractContentPartText(part: unknown): string | null {
  if (typeof part === 'string') {
    return part
  }

  if (!part || typeof part !== 'object') {
    return null
  }

  const record = part as Record<string, unknown>

  if (typeof record.text === 'string') {
    return record.text
  }

  if (typeof record.content === 'string') {
    return record.content
  }

  if (Array.isArray(record.content)) {
    return record.content
      .map((item) => extractContentPartText(item))
      .filter((item): item is string => !!item)
      .join('')
  }

  return null
}

function extractToolCalls(message: unknown): Array<Record<string, unknown>> {
  if (!message || typeof message !== 'object') {
    return []
  }

  const messageRecord = message as Record<string, unknown>
  const directToolCalls = messageRecord.tool_calls
  if (Array.isArray(directToolCalls)) {
    return directToolCalls.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
  }

  const additionalKwargs = messageRecord.additional_kwargs
  if (!additionalKwargs || typeof additionalKwargs !== 'object') {
    return []
  }

  const additionalToolCalls = (additionalKwargs as Record<string, unknown>).tool_calls
  if (!Array.isArray(additionalToolCalls)) {
    return []
  }

  return additionalToolCalls.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
}

function getToolCallName(toolCall: Record<string, unknown>): string | null {
  if (typeof toolCall.name === 'string' && toolCall.name) {
    return toolCall.name
  }

  const toolFunction = toolCall.function
  if (!toolFunction || typeof toolFunction !== 'object') {
    return null
  }

  const functionName = (toolFunction as Record<string, unknown>).name
  return typeof functionName === 'string' && functionName ? functionName : null
}

function getToolCallArgs(toolCall: Record<string, unknown>): Record<string, unknown> | null {
  if (toolCall.args && typeof toolCall.args === 'object') {
    return toolCall.args as Record<string, unknown>
  }

  const toolFunction = toolCall.function
  if (!toolFunction || typeof toolFunction !== 'object') {
    return null
  }

  const rawArgs = (toolFunction as Record<string, unknown>).arguments
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) {
    return null
  }

  try {
    const parsed = JSON.parse(rawArgs)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function extractToolCallRequest(toolCall: Record<string, unknown>): string {
  const args = getToolCallArgs(toolCall)
  if (!args) {
    return ''
  }

  const request = args.request
  return typeof request === 'string' ? request.trim() : ''
}

function getToolCallId(toolCall: Record<string, unknown>): string | null {
  return typeof toolCall.id === 'string' && toolCall.id ? toolCall.id : null
}

function resolveSubAgentRole(
  toolName: string,
  activeSubAgentRoles: Map<string, MultiAgentRoleConfig>,
): MultiAgentRoleConfig | undefined {
  const prefix = 'agent_'
  if (!toolName.startsWith(prefix)) {
    return undefined
  }

  const roleKey = toolName.slice(prefix.length)
  return activeSubAgentRoles.get(roleKey)
}

function stringifySubAgentResult(result: unknown): string {
  if (typeof result === 'string') {
    return result
  }

  if (!result || typeof result !== 'object') {
    return String(result ?? '')
  }

  const record = result as Record<string, unknown>
  if (record.success === false) {
    return typeof record.error === 'string' ? record.error : '子任务执行失败'
  }

  if (typeof record.display === 'string' && record.display.trim()) {
    return record.display
  }

  if (typeof record.message === 'string' && record.message.trim()) {
    return record.message
  }

  try {
    return JSON.stringify(record)
  } catch {
    return String(record)
  }
}

export type {
  BaseMessage,
  MultiAgentOrchestrator,
  MultiAgentOrchestratorConfig,
  MultiAgentStreamEvent,
}
