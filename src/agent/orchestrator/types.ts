import type { BaseMessage } from '@langchain/core/messages'
import type { CallbackHandlerMethods } from '@langchain/core/callbacks/base'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import type { StructuredToolInterface } from '@langchain/core/tools'
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint'

export interface MultiAgentRoleConfig {
  roleKey: string
  name: string
  description: string
  systemPromptTemplate: string
  allowedTools?: string[]
  avatar?: string
  /** 该角色专属 LLM 逻辑模型 ID，未配置时回落会话默认模型 */
  llmModelId?: string
}

export interface MultiAgentOrchestratorConfig {
  supervisor: MultiAgentRoleConfig
  subAgents: MultiAgentRoleConfig[]
  maxParallelAgents?: number
  ports: MultiAgentOrchestratorPorts
  /** LangGraph Checkpoint saver，传入后所有 agent 自动持久化运行时状态 */
  checkpointer?: BaseCheckpointSaver
  /**
   * Checkpoint 会话标识。同一 threadId 的多次调用可恢复上次状态。
   * 仅传入 checkpointer 而未传 threadId 时，调用方无法跨轮恢复，等同于不持久化。
   * 不传时回退为一次性随机值（保持无记忆语义）。
   */
  threadId?: string
  /**
   * 透传到 supervisor 与各子 agent 运行的 LangChain 回调。
   * 调用方据此采集每次 LLM 调用的 token 用量（如计费），不下发则不做任何采集。
   */
  callbacks?: CallbackHandlerMethods[]
}

export interface MultiAgentOrchestratorPorts {
  createLlm: (modelId?: string) => BaseChatModel | null
  buildTools: (roleKey: string, allowedTools?: string[]) => Promise<StructuredToolInterface[]>
}

export interface MultiAgentStreamInput {
  llmModel?: string
  messages: BaseMessage[]
}

export type MultiAgentStreamEvent =
  | { type: 'content_delta'; content: string }
  | { type: 'tool_call_start'; tool: string; toolCallId?: string; message?: string }
  | {
    type: 'tool_call_end'
    tool: string
    toolCallId?: string
    result: unknown
    /** 子角色工具结束时回传其创建/更新的工作流 ID */
    workflowId?: string
  }
  | { type: 'sub_agent_start'; roleKey: string; roleName: string; avatar: string; task?: string }
  | {
    type: 'sub_agent_end'
    roleKey: string
    roleName: string
    result: string
    tools: string[]
    /** 子角色本次创建或更新的工作流 ID，供上层接续与前端跳转 */
    workflowId?: string
  }
  | { type: 'done' }
  | { type: 'error'; message: string }

export interface MultiAgentOrchestrator {
  stream: (input: MultiAgentStreamInput) => AsyncGenerator<MultiAgentStreamEvent>
}
