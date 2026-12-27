import type { LlmMessage } from '../shared/base-types'
import { buildFallbackPlan } from './fallback'
import { parsePlanResponse } from './parse'
import { buildSystemPrompt, buildUserPrompt } from './prompts'
import { resolveShotCount } from './story-utils'
import type { ShortDramaPlanDependencyResult, ShortDramaPlanInput } from './types'

export async function planOriginalShortDrama(
  input: ShortDramaPlanInput,
  invokeStoryboardPlan: (messages: LlmMessage[]) => Promise<string>,
): Promise<ShortDramaPlanDependencyResult> {
  const shotCount = resolveShotCount(input.targetDuration)
  const shotDuration = Math.max(5, Math.ceil(input.targetDuration / shotCount))

  try {
    const content = await invokeStoryboardPlan([
      {
        role: 'system',
        content: buildSystemPrompt(input, shotCount, shotDuration),
      },
      {
        role: 'user',
        content: buildUserPrompt(input, shotCount, shotDuration, input.userMemoryContext),
      },
    ])
    return parsePlanResponse(content, input, shotCount, shotDuration)
  } catch (error) {
     
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[ShortDrama] LLM 规划调用失败，使用降级方案', {
      userId: input.userId,
      error: message,
    })
    return buildFallbackPlan(input, shotCount, shotDuration)
  }
}

export { buildWorkflowDraftFromPreparedPlan, prepareWorkflowDraft } from './draft'
export { planShortDrama } from './plan'
export { buildSystemPrompt, buildUserPrompt } from './prompts'
export { buildRenderPrompt } from './render-prompt'
export type { BuildRenderPromptInput } from './render-prompt'
export {
  buildCharacterTriviewPrompt,
  MAX_SHOT_CHARACTER_REFERENCES,
  MAX_VIDEO_REFERENCE_IMAGES,
} from './constants'
export type * from './types'