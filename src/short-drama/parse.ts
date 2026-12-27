import { asRecordArray, extractJsonObject, toTrimmedStringArray } from '../shared/llm-utils'
import type {
  ShortDramaCreateShotInput,
  ShortDramaPlanDependencyResult,
  ShortDramaPlanInput,
} from './types'
import { isCharacterShowcaseTemplate } from './helpers'
import {
  asString,
  buildCharacterShowcaseBeats,
  buildCharacterShowcaseEmotion,
  buildFallbackTitle,
  buildFinalPrompt,
  buildShortDramaBeats,
  buildShortDramaEmotion,
  buildTone,
  extractScene,
  extractShowcaseSubject,
  getStagePool,
  normalizeCharacters,
  buildStoryReferenceCast,
  resolveCharacterIdsFromNames,
} from './story-utils'
import { buildRenderPrompt } from './render-prompt'

export function parsePlanResponse(
  content: string,
  input: ShortDramaPlanInput,
  shotCount: number,
  shotDuration: number,
): ShortDramaPlanDependencyResult {
  let parsed: Record<string, unknown>
  try {
    parsed = extractJsonObject(content)
  } catch (parseError) {
    console.warn('[ShortDrama] 解析 LLM 规划响应 JSON 失败，使用降级解析', {
      userId: input.userId,
      error: parseError instanceof Error ? parseError.message : String(parseError),
      contentPreview: content.slice(0, 200),
    })
    parsed = {}
  }
  const title = asString(parsed.title) || buildFallbackTitle(input.story, input.templateMode)
  const summary = asString(parsed.summary) || input.story.trim()
  const scene = asString(parsed.scene) || extractScene(input.story.trim())
  const tone = asString(parsed.tone) || buildTone(input)
  const finalPrompt = asString(parsed.finalPrompt) || buildFinalPrompt(input, summary)
  const characters = normalizeCharacters(parsed.characters, input.story)
  const fallbackBeats = isCharacterShowcaseTemplate(input.templateMode)
    ? buildCharacterShowcaseBeats(
        input.story.trim(),
        characters[0] || extractShowcaseSubject(input.story.trim()),
        scene,
        shotCount,
        input.adjustment,
      )
    : buildShortDramaBeats(input.story.trim(), shotCount, input.adjustment)
  const rawBeats = toTrimmedStringArray(parsed.beats)
  const beats = Array.from({ length: shotCount }, (_, index) => (
    rawBeats[index] || fallbackBeats[index] || '剧情推进'
  ))

  const rawShotPlan = asRecordArray(parsed.shotPlan)
  const stagePool = getStagePool(input.templateMode, shotCount)
  const shotPlan: ShortDramaCreateShotInput[] = Array.from({ length: shotCount }, (_, index) => {
    const shot = rawShotPlan[index]
    const stage = asString(shot?.stage) || stagePool[index] || `阶段 ${index + 1}`
    const summaryText = asString(shot?.summary) || fallbackBeats[index] || summary
    const emotion = asString(shot?.emotion)
      || (
        isCharacterShowcaseTemplate(input.templateMode)
          ? buildCharacterShowcaseEmotion(stage, index, shotCount, input.adjustment)
          : buildShortDramaEmotion(summaryText, index, shotCount, input.adjustment)
      )

    return {
      stage,
      summary: summaryText,
      emotion,
      characterIds: resolveCharacterIdsFromNames(shot?.characterNames, characters),
      renderPrompt: buildRenderPrompt({
        story: input.story.trim(),
        scene,
        stage,
        summary: summaryText,
        emotion,
        shotDuration,
        adjustment: input.adjustment,
        templateMode: input.templateMode,
        promptOptions: input.promptOptions,
      }),
    }
  })

  return {
    title,
    summary,
    characters,
    referenceCast: buildStoryReferenceCast(characters),
    scene,
    beats,
    tone,
    finalPrompt,
    shotDuration,
    targetDuration: input.targetDuration,
    shotPlan,
  }
}