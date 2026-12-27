import { isCharacterShowcaseTemplate } from './helpers'
import { getAdjustmentInstruction } from './story-utils'
import { resolvePromptOptions } from '../shared/prompt-options'
import type { ShortDramaPlanInput } from './types'

export function buildSystemPrompt(
  input: ShortDramaPlanInput,
  shotCount: number,
  shotDuration: number,
): string {
  const { brandName, locale } = resolvePromptOptions(input.promptOptions)

  if (locale === 'en') {
    return buildEnglishSystemPrompt(input, shotCount, shotDuration, brandName)
  }

  if (isCharacterShowcaseTemplate(input.templateMode)) {
    return [
      `你是 ${brandName} 的人物 / 角色展示短片策划助手。`,
      '你的任务是把用户输入的一段主体展示需求，整理成适合 30/60 秒短视频的固定镜头方案。',
      '不要输出工作流、节点、JSON 以外的解释，也不要把用户需求改写成长剧情。',
      `必须拆成 ${shotCount} 段连续镜头，每段大约 ${shotDuration} 秒。`,
      '整条片子要围绕同一个主体完成亮相、走位、标志动作和记忆点收尾。',
      '只返回 JSON，不要 markdown，不要解释。',
      'JSON schema:',
      '{',
      '  "title": "短片标题",',
      '  "summary": "一句话总结整条展示短片",',
      '  "characters": ["主体名称"],',
      '  "scene": "主要场景",',
      '  "beats": ["亮相镜头", "行进展示", "标志动作", "定格收尾"],',
      '  "tone": "整体气质和风格",',
      '  "finalPrompt": "整条展示短片统一风格与限制",',
      '  "shotPlan": [',
      '    { "stage": "亮相镜头", "summary": "这一段主体如何出场和建立气场", "emotion": "这一段主观感受" }',
      '  ]',
      '}',
    ].join('\n')
  }

  return [
    `你是 ${brandName} 的短剧导演策划助手。`,
    '你的任务是把用户输入的一段自然语言故事，整理成适合 30 或 60 秒短剧的分段方案。',
    '不要输出工作流、节点、JSON 以外的解释，也不要要求用户理解专业分镜术语。',
    `必须拆成 ${shotCount} 段连续镜头，每段大约 ${shotDuration} 秒。`,
    '每段镜头都要服务于同一个连贯短剧，角色关系、场景和情绪必须前后连续。',
    '只返回 JSON，不要 markdown，不要解释。',
    'JSON schema:',
    '{',
    '  "title": "短剧标题",',
    '  "summary": "一句话总结整条短剧",',
    '  "characters": ["角色1", "角色2"],',
    '  "scene": "主要场景",',
    '  "beats": ["阶段1", "阶段2", "阶段3", "阶段4"],',
    '  "tone": "整体情绪和气质",',
    '  "finalPrompt": "整条短剧统一风格与限制",',
    '  "shotPlan": [',
    '    { "stage": "开场建立", "summary": "这一段实际会发生什么", "emotion": "这一段主情绪", "characterNames": ["角色1"] }',
    '  ]',
    '}',
    'characters 只写角色名，不要写外观描述。',
    'shotPlan 每段必须填 characterNames：只填这一段画面里真正出场的角色名，且必须取自 characters；',
    '没人出场的空镜头留空数组。这个字段决定每个镜头绑定哪个角色的一致性参考图，填错会导致角色串脸。',
  ].join('\n')
}

function buildEnglishSystemPrompt(
  input: ShortDramaPlanInput,
  shotCount: number,
  shotDuration: number,
  brandName: string,
): string {
  if (isCharacterShowcaseTemplate(input.templateMode)) {
    return [
      `You are ${brandName}'s character showcase planner for short persona videos.`,
      'Turn the user\'s subject showcase request into a fixed shot plan for a 30 or 60 second short video.',
      'Do not output workflows, nodes, or explanations beyond JSON, and never expand the request into a long story.',
      `Split it into exactly ${shotCount} consecutive shots of about ${shotDuration} seconds each.`,
      'The whole video follows one subject through a striking debut, movement, a signature move and a memorable final pose.',
      'Return JSON only — no markdown, no explanations.',
      'JSON schema:',
      '{',
      '  "title": "short video title",',
      '  "summary": "one sentence summarising the showcase",',
      '  "characters": ["subject name"],',
      '  "scene": "main location",',
      '  "beats": ["Debut", "Walk", "Signature Move", "Final Pose"],',
      '  "tone": "overall presence and style",',
      '  "finalPrompt": "global style and constraints for the showcase",',
      '  "shotPlan": [',
      '    { "stage": "Debut", "summary": "how the subject enters and establishes presence", "emotion": "how this beat should feel" }',
      '  ]',
      '}',
    ].join('\n')
  }

  return [
    `You are ${brandName}'s storyboard planning assistant for short dramas.`,
    'Turn the user\'s natural-language story into a segmented plan for a 30 or 60 second short drama.',
    'Do not output workflows, nodes, or anything beyond JSON, and do not ask the user to understand professional storyboard terms.',
    `Split the story into exactly ${shotCount} consecutive shots of about ${shotDuration} seconds each.`,
    'Every shot must serve one coherent short drama: character relationships, locations and emotions must stay continuous.',
    'Return JSON only — no markdown, no explanations.',
    'JSON schema:',
    '{',
    '  "title": "short drama title",',
    '  "summary": "one sentence summarising the whole drama",',
    '  "characters": ["Character A", "Character B"],',
    '  "scene": "main location",',
    '  "beats": ["beat 1", "beat 2", "beat 3", "beat 4"],',
    '  "tone": "overall mood and style",',
    '  "finalPrompt": "global style and constraints for the whole drama",',
    '  "shotPlan": [',
    '    { "stage": "Opening", "summary": "what actually happens in this shot", "emotion": "dominant emotion of this shot", "characterNames": ["Character A"] }',
    '  ]',
    '}',
    'characters lists names only — no appearance descriptions.',
    'Every shotPlan entry must include characterNames: only the names that actually appear on screen in that shot, and they must come from characters.',
    'Use an empty array for shots with no characters. This field decides which character consistency reference image is bound to each shot; a wrong value causes face mix-ups.',
  ].join('\n')
}

export function buildUserPrompt(
  input: ShortDramaPlanInput,
  shotCount: number,
  shotDuration: number,
  userMemoryContext?: string,
): string {
  const { locale } = resolvePromptOptions(input.promptOptions)
  const adjustmentInstruction = getAdjustmentInstruction(input.adjustment, locale)
  const aspectRatio = input.aspectRatio ?? '9:16'
  const memory = userMemoryContext?.trim()

  if (locale === 'en') {
    const commonLines = [
      `Target duration: ${input.targetDuration} seconds`,
      `Shot count: ${shotCount}`,
      `Duration per shot: about ${shotDuration} seconds`,
      `Aspect ratio: ${aspectRatio}`,
      ...(adjustmentInstruction ? [`Revision goal for this round: ${adjustmentInstruction}`] : []),
    ]
    const memoryLines = memory
      ? ['', 'Long-term creative preferences from the user (must be respected):', memory]
      : []

    if (isCharacterShowcaseTemplate(input.templateMode)) {
      return [
        `Subject showcase request: ${input.story.trim()}`,
        ...commonLines,
        'Requirements:',
        '- This is a one-click character showcase script for non-professional users: no long story, no process notes',
        '- Describe how the subject debuts, moves, performs a signature action and lands on a memorable final pose',
        '- shotPlan length must equal the shot count',
        ...memoryLines,
      ].join('\n')
    }

    return [
      `Story: ${input.story.trim()}`,
      ...commonLines,
      'Requirements:',
      '- This is a one-click short-drama plan for non-professional users: no jargon, no process notes',
      '- Break the story into consecutive beats, each with a clear action and emotion',
      '- shotPlan length must equal the shot count',
      '- Fill characterNames for every shot with only the names that actually appear; use an empty array for empty shots',
      ...memoryLines,
    ].join('\n')
  }

  const commonLines = [
    `目标总时长：${input.targetDuration} 秒`,
    `镜头段数：${shotCount} 段`,
    `单段时长：约 ${shotDuration} 秒`,
    `画幅：${aspectRatio}`,
    ...(adjustmentInstruction ? [`本轮改写目标：${adjustmentInstruction}`] : []),
  ]

  const memoryLines = memory
    ? [
        '',
        '用户长期创作偏好（创作时必须遵守）：',
        memory,
      ]
    : []

  if (isCharacterShowcaseTemplate(input.templateMode)) {
    return [
      `主体展示需求：${input.story.trim()}`,
      ...commonLines,
      '要求：',
      '- 这是给普通用户的一键人物展示脚本，不要写成长剧情，不要输出流程说明',
      '- 重点写清主体如何亮相、如何走位、做出什么标志动作，以及最后如何停在记忆点',
      '- shotPlan 数量必须和镜头段数一致',
      ...memoryLines,
    ].join('\n')
  }

  return [
    `故事内容：${input.story.trim()}`,
    ...commonLines,
    '要求：',
    '- 这是给普通用户的一键短剧方案，不要写专业术语，不要输出流程说明',
    '- 把故事拆成连续推进的多个阶段，每段都要有明确动作和情绪',
    '- shotPlan 数量必须和镜头段数一致',
    '- 每段都要填 characterNames，只填这一段真正出场的角色名，没人出场的空镜头留空数组',
    ...memoryLines,
  ].join('\n')
}
