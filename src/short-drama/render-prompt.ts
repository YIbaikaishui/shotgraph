import { isCharacterShowcaseTemplate } from './helpers'
import { getAdjustmentInstruction } from './story-utils'
import type { PromptOptions } from '../shared/prompt-options'
import { isEnglishPrompts } from '../shared/prompt-options'

export interface BuildRenderPromptInput {
  story: string
  scene?: string
  stage: string
  summary: string
  emotion?: string
  shotDuration: number
  adjustment?: string
  templateMode?: string
  promptOptions?: PromptOptions
}

export function buildRenderPrompt(input: BuildRenderPromptInput): string {
  if (isEnglishPrompts(input.promptOptions)) {
    return buildEnglishRenderPrompt(input)
  }

  if (isCharacterShowcaseTemplate(input.templateMode)) {
    return [
      `围绕"${input.summary}"组织一个约 ${input.shotDuration} 秒的人物 / 角色展示镜头。`,
      '这是主体展示模板，镜头重点是主体亮相、走位、动作和记忆点收尾。',
      input.scene ? `场景：${input.scene}。` : '',
      `镜头阶段：${input.stage}。`,
      `原始需求：${input.story}。`,
      input.emotion ? `这一段主观感受：${input.emotion}。` : '',
      getAdjustmentInstruction(input.adjustment)
        ? `额外要求：${getAdjustmentInstruction(input.adjustment)}。`
        : '',
      '要求主体始终清晰突出，服装和姿态连续，动作利落，不要字幕、贴纸、水印、logo 和多余文字。',
    ].filter(Boolean).join(' ')
  }

  return [
    `围绕"${input.summary}"组织一个约 ${input.shotDuration} 秒的连续短剧画面。`,
    `镜头阶段：${input.stage}。`,
    `整体故事背景：${input.story}。`,
    input.emotion ? `情绪：${input.emotion}。` : '',
    getAdjustmentInstruction(input.adjustment)
      ? `额外要求：${getAdjustmentInstruction(input.adjustment)}。`
      : '',
    '要求人物和场景连续，动作清楚，情绪自然，不要字幕、贴纸、水印、logo 和多余文字。',
  ].filter(Boolean).join(' ')
}

function buildEnglishRenderPrompt(input: BuildRenderPromptInput): string {
  const adjustment = getAdjustmentInstruction(input.adjustment, 'en')
  if (isCharacterShowcaseTemplate(input.templateMode)) {
    return [
      `Build a ~${input.shotDuration}s character showcase shot around "${input.summary}".`,
      'This is the subject showcase template: the shot focuses on the subject\'s debut, movement, signature action and memorable final pose.',
      input.scene ? `Scene: ${input.scene}.` : '',
      `Shot stage: ${input.stage}.`,
      `Original request: ${input.story}.`,
      input.emotion ? `Feeling of this beat: ${input.emotion}.` : '',
      adjustment ? `Extra requirement: ${adjustment}.` : '',
      'Keep the subject clear and prominent, wardrobe and pose continuous, actions crisp; no subtitles, stickers, watermarks, logos or extra text.',
    ].filter(Boolean).join(' ')
  }

  return [
    `Build a ~${input.shotDuration}s continuous short-drama shot around "${input.summary}".`,
    `Shot stage: ${input.stage}.`,
    `Overall story background: ${input.story}.`,
    input.emotion ? `Emotion: ${input.emotion}.` : '',
    adjustment ? `Extra requirement: ${adjustment}.` : '',
    'Keep characters and locations continuous, actions clear, emotions natural; no subtitles, stickers, watermarks, logos or extra text.',
  ].filter(Boolean).join(' ')
}
