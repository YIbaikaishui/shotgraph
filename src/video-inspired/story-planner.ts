import type { LlmMessage } from '../shared/base-types'
import {
  asRecordArray,
  extractJsonObject,
  toTrimmedStringArray,
} from '../shared/llm-utils'
import { resolvePromptOptions } from '../shared/prompt-options'
import { buildTone } from '../short-drama/story-utils'
import type {
  ShortDramaCreateShotInput,
  ShortDramaPlanDependencyResult,
  ShortDramaPlanInput,
  ShortDramaReferenceCharacter,
} from '../short-drama/types'

export function buildNewStoryMessages(
  input: ShortDramaPlanInput,
  characters: ShortDramaReferenceCharacter[],
  worldContext: string,
): LlmMessage[] {
  const { brandName, locale } = resolvePromptOptions(input.promptOptions)
  const characterDescriptions = characters.map((c) => [
    `- ${c.id}: ${c.name}`,
    c.appearance ? (locale === 'en' ? `  Appearance: ${c.appearance}` : `  外貌：${c.appearance}`) : '',
    c.outfit ? (locale === 'en' ? `  Outfit: ${c.outfit}` : `  服装：${c.outfit}`) : '',
    c.hairstyle ? (locale === 'en' ? `  Hair: ${c.hairstyle}` : `  发型：${c.hairstyle}`) : '',
    c.personality ? (locale === 'en' ? `  Personality: ${c.personality}` : `  性格：${c.personality}`) : '',
    c.relation ? (locale === 'en' ? `  Relation: ${c.relation}` : `  关系：${c.relation}`) : '',
  ].filter(Boolean).join('\n')).join('\n')

  const memory = input.userMemoryContext?.trim()

  if (locale === 'en') {
    return [
      {
        role: 'system',
        content: [
          `You are ${brandName}'s short-drama writing assistant.`,
          'The user provides character profiles extracted from a video plus a request for a new story.',
          'Create a brand-new short-drama plan around these characters.',
          '',
          'Rules:',
          '- Decide the shot count yourself based on the story (usually 3-10 shots)',
          '- Decide each shot duration yourself (between 3 and 8 seconds)',
          '- You must use the provided characters and keep their appearance unchanged',
          '- Wardrobe and locations may change, but faces and body types must stay consistent',
          '- Every shotPlan entry must list characterIds (using the character ids)',
          '- renderPrompt must include the appearance of the characters in that shot to keep consistency',
          'Return JSON only — no markdown, no explanations.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          `User request: ${input.story.trim()}`,
          `Aspect ratio: ${input.aspectRatio ?? '9:16'}`,
          worldContext ? `Source world context: ${worldContext}` : '',
          '',
          'Available characters:',
          characterDescriptions,
          '',
          'Return this JSON structure:',
          '{',
          '  "title": "short drama title",',
          '  "summary": "one sentence summarising the new plot",',
          '  "scene": "main location description",',
          '  "tone": "overall tone",',
          '  "shotPlan": [',
          '    {',
          '      "stage": "shot title",',
          '      "summary": "what happens in this shot",',
          '      "emotion": "emotional mood",',
          '      "durationSeconds": 5,',
          '      "renderPrompt": "detailed visual prompt (must include character appearance)",',
          '      "characterIds": ["character-1"],',
          '      "dialogue": "optional line spoken in this shot"',
          '    }',
          '  ]',
          '}',
          ...(memory ? ['', 'Long-term creative preferences from the user (must be respected):', memory] : []),
        ].filter(Boolean).join('\n'),
      },
    ]
  }

  return [
    {
      role: 'system',
      content: [
        `你是 ${brandName} 的短剧创作助手。`,
        '用户提供了一组从视频中提取的角色档案，以及一个新的故事需求。',
        '你的任务是基于这些角色，创作一个全新的短剧方案。',
        '',
        '规则：',
        '- 镜头数量由你根据故事需要自由决定（通常 3~10 个镜头）',
        '- 每个镜头时长由你决定（3~8 秒之间）',
        '- 必须使用提供的角色，保持其外貌特征不变',
        '- 可以改变角色的服装和场景，但面部和体型特征必须一致',
        '- shotPlan 中每个镜头必须指定 characterIds（使用角色的 id）',
        '- renderPrompt 必须包含该镜头出现的角色外貌描述，确保生成一致性',
        '只返回 JSON，不要 markdown，不要解释。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `用户需求：${input.story.trim()}`,
        `画幅：${input.aspectRatio ?? '9:16'}`,
        worldContext ? `原始世界观：${worldContext}` : '',
        '',
        '可用角色：',
        characterDescriptions,
        '',
        '请输出以下 JSON 结构：',
        '{',
        '  "title": "短剧标题",',
        '  "summary": "一句话概述新剧情",',
        '  "scene": "主要场景描述",',
        '  "tone": "整体调性",',
        '  "shotPlan": [',
        '    {',
        '      "stage": "镜头标题",',
        '      "summary": "这个镜头发生了什么",',
        '      "emotion": "情绪氛围",',
        '      "durationSeconds": 5,',
        '      "renderPrompt": "详细的画面生成提示（必须包含角色外貌描述）",',
        '      "characterIds": ["character-1"],',
        '      "dialogue": "可选的这一镜台词"',
        '    }',
        '  ]',
        '}',
        ...(memory ? ['', '用户长期创作偏好（创作时必须遵守）：', memory] : []),
      ].filter(Boolean).join('\n'),
    },
  ]
}

export function parseNewStoryResponse(
  content: string,
  input: ShortDramaPlanInput,
  characters: ShortDramaReferenceCharacter[],
): ShortDramaPlanDependencyResult {
  const parsed = extractJsonObject(content)
  const rawShotPlan = asRecordArray(parsed.shotPlan)

  if (rawShotPlan.length === 0) {
    throw new Error('模型未返回有效的镜头方案')
  }

  const shotPlan: ShortDramaCreateShotInput[] = rawShotPlan.map((shot, index) => {
    const durationSeconds = typeof shot.durationSeconds === 'number' && shot.durationSeconds >= 2
      ? Math.min(10, Math.round(shot.durationSeconds))
      : 5
    const dialogue = readString(shot, 'dialogue')

    return {
      stage: readString(shot, 'stage') ?? `镜头 ${index + 1}`,
      summary: readString(shot, 'summary') ?? `第 ${index + 1} 个镜头`,
      emotion: readString(shot, 'emotion'),
      durationSeconds,
      renderPrompt: readString(shot, 'renderPrompt') ?? readString(shot, 'summary') ?? '',
      dialogue,
      characterIds: resolveCharacterIds(shot.characterIds, characters),
    }
  })

  const totalDuration = shotPlan.reduce((sum, shot) => sum + (shot.durationSeconds ?? 5), 0)

  return {
    title: readString(parsed, 'title') ?? '新剧情短片',
    summary: readString(parsed, 'summary') ?? input.story.trim(),
    characters: characters.map((c) => c.name),
    scene: readString(parsed, 'scene') ?? '由 AI 自动设定',
    beats: shotPlan.map((shot) => shot.summary),
    tone: readString(parsed, 'tone') ?? buildTone(input, '电影感'),
    finalPrompt: input.story.trim(),
    shotDuration: Math.round(totalDuration / shotPlan.length),
    targetDuration: totalDuration,
    shotPlan,
    referenceCast: characters,
  }
}

function resolveCharacterIds(
  value: unknown,
  characters: ShortDramaReferenceCharacter[],
): string[] {
  const ids = toTrimmedStringArray(value)
  if (ids.length > 0) {
    return ids.filter((id) => characters.some((c) => c.id === id))
  }
  return characters.length > 0 ? [characters[0]!.id] : []
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}
