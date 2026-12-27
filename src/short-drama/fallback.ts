import type { ShortDramaPlanDependencyResult, ShortDramaPlanInput } from './types'
import { isCharacterShowcaseTemplate } from './helpers'
import {
  buildCharacterShowcaseBeats,
  buildCharacterShowcaseEmotion,
  buildFallbackTitle,
  buildFinalPrompt,
  buildShortDramaBeats,
  buildShortDramaEmotion,
  buildStoryReferenceCast,
  buildTone,
  extractScene,
  extractShowcaseSubject,
  getStagePool,
  normalizeCharacters,
} from './story-utils'
import { buildRenderPrompt } from './render-prompt'

export function buildFallbackPlan(
  input: ShortDramaPlanInput,
  shotCount: number,
  shotDuration: number,
): ShortDramaPlanDependencyResult {
  if (isCharacterShowcaseTemplate(input.templateMode)) {
    return buildCharacterShowcaseFallbackPlan(input, shotCount, shotDuration)
  }

  const story = input.story.trim().replace(/\s+/g, ' ')
  const characters = normalizeCharacters([], story)
  const scene = extractScene(story)
  const beats = buildShortDramaBeats(story, shotCount, input.adjustment)
  const stagePool = getStagePool(input.templateMode, shotCount)
  const shotPlan = beats.map((beat, index) => {
    const stage = stagePool[index] || `阶段 ${index + 1}`
    const emotion = buildShortDramaEmotion(beat, index, shotCount, input.adjustment)
    return {
      stage,
      summary: beat,
      emotion,
      renderPrompt: buildRenderPrompt({
        story,
        scene,
        stage,
        summary: beat,
        emotion,
        shotDuration,
        adjustment: input.adjustment,
        templateMode: input.templateMode,
        promptOptions: input.promptOptions,
      }),
      referenceSegment: undefined,
      lockedIdentityPolicy: undefined,
      outfitChangePolicy: undefined,
      hairstyleChangePolicy: undefined,
      editInstruction: undefined,
      sourceSummary: undefined,
    }
  })

  return {
    title: buildFallbackTitle(story, input.templateMode),
    summary: story.length > 80 ? `${story.slice(0, 80)}...` : story,
    characters,
    scene,
    beats,
    tone: buildTone(input),
    finalPrompt: buildFinalPrompt(input, story),
    shotDuration,
    targetDuration: input.targetDuration,
    shotPlan,
  }
}

export function buildCharacterShowcaseFallbackPlan(
  input: ShortDramaPlanInput,
  shotCount: number,
  shotDuration: number,
): ShortDramaPlanDependencyResult {
  const story = input.story.trim().replace(/\s+/g, ' ')
  const subject = extractShowcaseSubject(story)
  const scene = extractScene(story)
  const beats = buildCharacterShowcaseBeats(
    story,
    subject,
    scene,
    shotCount,
    input.adjustment,
  )
  const stagePool = getStagePool(input.templateMode, shotCount)
  // 人物展示短片全程只有同一个主体，每段都绑定它，避免角色卡退化成"没人引用"。
  const subjectCharacterIds = ['story-character-1']
  const shotPlan = beats.map((beat, index) => {
    const stage = stagePool[index] || `阶段 ${index + 1}`
    const emotion = buildCharacterShowcaseEmotion(stage, index, shotCount, input.adjustment)
    return {
      stage,
      summary: beat,
      emotion,
      characterIds: subjectCharacterIds,
      renderPrompt: buildRenderPrompt({
        story,
        scene,
        stage,
        summary: beat,
        emotion,
        shotDuration,
        adjustment: input.adjustment,
        templateMode: input.templateMode,
        promptOptions: input.promptOptions,
      }),
      referenceSegment: undefined,
      lockedIdentityPolicy: undefined,
      outfitChangePolicy: undefined,
      hairstyleChangePolicy: undefined,
      editInstruction: undefined,
      sourceSummary: undefined,
    }
  })

  return {
    title: `${subject}人物展示短片`,
    summary: `用 ${input.targetDuration} 秒展示主体 ${subject} 的亮相、动作和收尾气场。`,
    characters: [subject],
    referenceCast: buildStoryReferenceCast([subject]),
    scene,
    beats,
    tone: buildTone(input, '突出主体气场、姿态和记忆点收尾'),
    finalPrompt: buildFinalPrompt(input, story),
    shotDuration,
    targetDuration: input.targetDuration,
    shotPlan,
  }
}