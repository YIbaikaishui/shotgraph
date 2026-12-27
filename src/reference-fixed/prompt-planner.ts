import { extractJsonObject, toTrimmedStringArray } from '../shared/llm-utils'
import type { LlmMessage } from '../shared/base-types'
import { formatMs } from '../shared/storyboard-helpers'
import { resolvePromptOptions } from '../shared/prompt-options'
import type { ReferenceFixedPromptPlannerInput, ReferenceFixedPromptSegment } from '../shared/workflow-types'

export async function buildReferenceFixedSegmentPrompts(
  input: ReferenceFixedPromptPlannerInput,
  invokeStoryboardPlan: (messages: LlmMessage[]) => Promise<string>,
): Promise<string[]> {
  try {
    const content = await invokeStoryboardPlan([
      {
        role: 'system',
        content: buildSystemPrompt(input),
      },
      {
        role: 'user',
        content: buildUserPrompt(input),
      },
    ])
    const parsed = extractJsonObject(content)
    const prompts = toTrimmedStringArray(parsed.prompts)
    if (prompts.length !== input.segmentCount) {
      throw new Error(`Expected ${input.segmentCount} segment prompts, received ${prompts.length}`)
    }

    return prompts.map((prompt, index) => normalizePrompt(prompt, input.segments[index]))
  } catch {
    return input.segments.map((segment) => buildFallbackPrompt(input.story, segment))
  }
}

function buildSystemPrompt(input: ReferenceFixedPromptPlannerInput): string {
  const { brandName, locale } = resolvePromptOptions(input.promptOptions)

  if (locale === 'en') {
    return [
      `You are ${brandName}'s prompt planner for reference-fixed edits.`,
      'This task is not story planning and does not decide the segment count: you only polish fixed-template prompts for video segments that are already defined.',
      'You must keep the principle "reuse the camera movement, rhythm and pauses of the matching source time range, then rewrite subject / action / content as requested".',
      'Do not invent new plot, do not change the number of segments, and do not output explanations.',
      'Return JSON only — no markdown.',
      'JSON schema:',
      '{',
      '  "prompts": ["segment 1 prompt", "segment 2 prompt"]',
      '}',
    ].join('\n')
  }

  return [
    `你是 ${brandName} 的参考成片改编提示词助手。`,
    '当前任务不是规划剧情，也不是决定分段数量，而是只为已经确定好的视频片段润色固定模板提示词。',
    '你必须保留"沿用原片对应时间段的镜头运动、节奏和停顿感，再按用户要求改写主体/动作/内容"这条原则。',
    '不要擅自新增剧情，不要改变段数，不要输出解释。',
    '只返回 JSON，不要 markdown。',
    'JSON schema:',
    '{',
    '  "prompts": ["第 1 段提示词", "第 2 段提示词"]',
    '}',
  ].join('\n')
}

function buildUserPrompt(input: ReferenceFixedPromptPlannerInput): string {
  const { locale } = resolvePromptOptions(input.promptOptions)
  const segmentLines = input.segments.map((segment) => {
    const start = formatMs(segment.startMs)
    const end = formatMs(segment.endMs)
    return locale === 'en'
      ? `- Segment ${segment.index + 1}: ${start} - ${end}, duration ${segment.durationSeconds}s`
      : `- 第 ${segment.index + 1} 段：${start} - ${end}，时长 ${segment.durationSeconds} 秒`
  })

  if (locale === 'en') {
    return [
      `Rewrite request: ${input.story.trim()}`,
      `Output aspect ratio: ${input.aspectRatio}`,
      `Segment count: ${input.segmentCount}`,
      'Segments:',
      ...segmentLines,
      'Requirements:',
      '- Output exactly one English prompt per segment',
      '- Every prompt must explicitly keep the camera movement, rhythm and pauses of its source time range',
      '- Every prompt must rewrite subject, action and content to match the rewrite request',
      '- No subtitles, watermarks, stickers, logos or extra text',
      '- Do not write "segment N"; output only the prompt body used by the video-edit node',
    ].join('\n')
  }

  return [
    `改写要求：${input.story.trim()}`,
    `输出画幅：${input.aspectRatio}`,
    `固定段数：${input.segmentCount}`,
    '片段信息：',
    ...segmentLines,
    '要求：',
    '- 每段只输出一个中文提示词',
    '- 每段都要明确保留对应时间段的镜头运动、节奏和停顿感',
    '- 每段都要把主体、动作和内容改写到用户要求上',
    '- 不要出现字幕、水印、贴纸、logo 和多余文字',
    '- 不要写"第几段"，直接输出给视频编辑节点使用的提示词正文',
  ].join('\n')
}

function buildFallbackPrompt(
  story: string,
  segment: ReferenceFixedPromptSegment,
  locale: 'zh' | 'en' = 'zh',
): string {
  if (locale === 'en') {
    return [
      'Keep the camera movement, rhythm and pauses of the matching source time range.',
      `Rewrite the subject and content as: ${story.trim()}.`,
      `This is segment ${segment.index + 1}, covering ${formatMs(segment.startMs)} to ${formatMs(segment.endMs)} (${segment.durationSeconds}s).`,
      'Keep the subject clear and the action continuous; no subtitles, watermarks, stickers, logos or extra text.',
    ].join(' ')
  }

  return [
    '保留原片对应时间段的镜头运动、节奏和停顿感。',
    `把主体和内容改写为：${story.trim()}。`,
    `当前处理第 ${segment.index + 1} 段，对应 ${formatMs(segment.startMs)} 到 ${formatMs(segment.endMs)}，时长 ${segment.durationSeconds} 秒。`,
    '要求主体明确、动作连贯，不要字幕、水印、贴纸、logo 和多余文字。',
  ].join(' ')
}

function normalizePrompt(
  prompt: string,
  segment?: ReferenceFixedPromptSegment,
): string {
  const normalized = prompt.trim()
  if (normalized) {
    return normalized
  }

  return buildFallbackPrompt('保持改编主体与内容一致', segment ?? {
    index: 0,
    startMs: 0,
    endMs: 5000,
    durationSeconds: 5,
  })
}
