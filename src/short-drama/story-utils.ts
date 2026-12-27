import { toTrimmedStringArray } from '../shared/llm-utils'
import { resolvePromptOptions, type PromptLocale } from '../shared/prompt-options'
import { isCharacterShowcaseTemplate } from './helpers'
import {
  CHARACTER_SHOWCASE_STAGE_POOL_FOUR,
  CHARACTER_SHOWCASE_STAGE_POOL_SIX,
  SHORT_DRAMA_STAGE_POOL,
} from './constants'
import type { ShortDramaPlanInput, ShortDramaReferenceCharacter } from './types'

export function resolveShotCount(targetDuration: number): number {
  return targetDuration >= 60 ? 6 : 4
}

export function buildShortDramaBeats(story: string, shotCount: number, adjustment?: string): string[] {
  const segments = story
    .split(/[，。！？]/)
    .map((segment) => segment.trim())
    .filter(Boolean)

  const defaults = getShortDramaDefaultBeats(adjustment)

  return Array.from({ length: shotCount }, (_, index) => {
    const fallbackBeat = defaults[index] ?? defaults[defaults.length - 1] ?? '剧情继续推进'
    return segments[index] ?? fallbackBeat
  })
}

export function buildCharacterShowcaseBeats(
  story: string,
  subject: string,
  scene: string,
  shotCount: number,
  adjustment?: string,
): string[] {
  const action = extractShowcaseAction(story)
  const ending = extractShowcaseEnding(story)
  const stagePool = shotCount >= 6
    ? CHARACTER_SHOWCASE_STAGE_POOL_SIX
    : CHARACTER_SHOWCASE_STAGE_POOL_FOUR

  const defaults = stagePool.map((stage) => {
    if (stage === '亮相镜头') {
      return `${subject}在${scene}先完成一次足够抓眼的亮相，把人物气场立住。`
    }

    if (stage === '行进展示') {
      return `${subject}开始朝镜头移动或走位，让整体气场逐步压上来。`
    }

    if (stage === '转身细节') {
      return `${subject}通过转身、眼神或服装细节继续强化角色辨识度。`
    }

    if (stage === '标志动作') {
      return `${subject}${action}，用最干净的一次动作展示这条短片的核心记忆点。`
    }

    if (stage === '气场推进') {
      return `${subject}继续把姿态和压迫感往上推，让主体表现更完整。`
    }

    return `${subject}${ending}`
  })

  switch (adjustment) {
    case 'more_drama':
      defaults[0] = `${subject}在${scene}先用更抓人的亮相把主体气场直接打出来。`
      defaults[1] = `${subject}朝镜头推进时保持更强的压迫感和存在感。`
      break
    case 'faster':
      defaults[1] = `${subject}更快进入走位和动作，不做多余铺垫。`
      if (shotCount >= 6) {
        defaults[2] = `${subject}用更干净利落的细节转场把节奏继续拉快。`
      }
      break
    case 'twist_ending':
      defaults[defaults.length - 1] = `${subject}${ending.replace('停在', '最后停在')}，并让收尾更有停顿和记忆点。`
      break
    case 'stronger_characters':
      defaults[0] = `${subject}亮相时要把服装、姿态和身份特征立得更鲜明。`
      defaults[2] = shotCount >= 6
        ? `${subject}通过转身细节进一步强化辨识度和角色设定。`
        : `${subject}${action}，动作里要明显带出角色辨识度和姿态特征。`
      break
    default:
      break
  }

  return defaults.slice(0, shotCount)
}

export function buildShortDramaEmotion(
  summary: string,
  index: number,
  shotCount: number,
  adjustment?: string,
): string {
  const normalizedSummary = summary.trim()

  if (index === shotCount - 1) {
    return adjustment === 'twist_ending' ? '意外停顿' : '余韵收住'
  }

  if (/冲突|爆发|反转|真相|崩|失控|争执|对峙/.test(normalizedSummary)) {
    return adjustment === 'faster' ? '紧张爆发' : '张力拉满'
  }

  if (/压抑|隐忍|克制|沉默|犹豫|委屈/.test(normalizedSummary)) {
    return '压抑克制'
  }

  if (/温柔|支持|理解|和解|释然|团圆|治愈/.test(normalizedSummary)) {
    return '温柔回暖'
  }

  if (index === 0) {
    return '状态建立'
  }

  return adjustment === 'more_drama' ? '情绪抬升' : '自然推进'
}

export function buildCharacterShowcaseEmotion(
  stage: string,
  index: number,
  shotCount: number,
  adjustment?: string,
): string {
  if (/亮相/.test(stage)) {
    return adjustment === 'more_drama' ? '强势亮相' : '亮相压场'
  }

  if (/行进|推进/.test(stage)) {
    return adjustment === 'faster' ? '利落推进' : '气场推进'
  }

  if (/动作/.test(stage)) {
    return '利落爆发'
  }

  if (/定格|收尾/.test(stage) || index === shotCount - 1) {
    return adjustment === 'twist_ending' ? '记忆点停顿' : '冷感收束'
  }

  return '主体展示'
}

export function normalizeCharacters(rawCharacters: unknown, story: string): string[] {
  const characters = toTrimmedStringArray(rawCharacters)
  if (characters.length > 0) {
    return characters.slice(0, 4)
  }

  const matches = Array.from(story.matchAll(/我|他|她|它|我们|小狗|小猫|朋友|同学|室友|主角/g))
    .map((match) => match[0])
  const unique = [...new Set(matches)]
  return unique.length > 0 ? unique.slice(0, 4) : ['主角']
}

/**
 * 角色 ID 一律由后端按名单顺序分配，LLM 只输出角色名。
 * 否则模型自造的 ID 和 referenceCast 的 ID 对不上，按镜头绑定角色卡时就会全部落空。
 */
export function buildStoryReferenceCastId(name: string, characters: string[]): string {
  const index = characters.findIndex((item) => item === name)
  return `story-character-${index >= 0 ? index + 1 : characters.length + 1}`
}

/**
 * 把 LLM 输出的在场角色名解析成角色 ID。
 * 宽松匹配：先精确命中，再退化为互相包含，容忍模型把「林小满」写成「小满」。
 */
export function resolveCharacterIdsFromNames(
  rawNames: unknown,
  characters: string[],
): string[] {
  const requestedNames = toTrimmedStringArray(rawNames)
  if (requestedNames.length === 0) {
    return []
  }

  const ids: string[] = []
  for (const requested of requestedNames) {
    const matchIndex = characters.findIndex((name) => (
      name === requested || name.includes(requested) || requested.includes(name)
    ))
    if (matchIndex < 0) {
      continue
    }

    const id = `story-character-${matchIndex + 1}`
    if (!ids.includes(id)) {
      ids.push(id)
    }
  }

  return ids
}

/** 用角色名列表生成最小 referenceCast，供下游物化角色卡节点。 */
export function buildStoryReferenceCast(characters: string[]): ShortDramaReferenceCharacter[] {
  return characters.map((name, index) => ({
    id: `story-character-${index + 1}`,
    name,
  }))
}

export function buildFinalPrompt(input: ShortDramaPlanInput, story: string): string {
  const { locale } = resolvePromptOptions(input.promptOptions)
  if (locale === 'en') {
    const parts = [
      `A ${input.targetDuration}-second short film in ${input.aspectRatio ?? '9:16'} framing.`,
      `Story: ${story}.`,
    ]
    const adjustmentInstruction = getAdjustmentInstruction(input.adjustment, 'en')
    if (adjustmentInstruction) {
      parts.push(`Extra requirement: ${adjustmentInstruction}.`)
    }
    parts.push('Keep characters consistent, actions continuous and emotions natural; no subtitles, stickers, watermarks, logos or extra text.')
    return parts.join(' ')
  }

  const parts = [
    `一条${input.targetDuration}秒的中文短片，${input.aspectRatio ?? '9:16'}构图。`,
    `故事内容：${story}。`,
  ]
  const adjustmentInstruction = getAdjustmentInstruction(input.adjustment)
  if (adjustmentInstruction) {
    parts.push(`额外要求：${adjustmentInstruction}。`)
  }
  parts.push('要求角色一致、动作连贯、情绪自然，不要字幕、贴纸、水印、logo 和多余文字。')
  return parts.join(' ')
}

export function buildTone(_input: ShortDramaPlanInput, suffix?: string): string {
  return suffix?.trim() || '整体情绪自然'
}

export function buildFallbackTitle(story: string, templateMode?: string): string {
  if (isCharacterShowcaseTemplate(templateMode)) {
    return `${extractShowcaseSubject(story)}人物展示短片`
  }

  const characters = normalizeCharacters([], story)
  return characters[0] ? `${characters[0]}短剧` : '短剧方案'
}

export function extractScene(story: string): string {
  const normalized = story.trim()

  const sceneMatch = normalized.match(
    /在([^，。！？\s]{2,12}?)(?:吃饭|散步|聊天|玩|拍视频|逛街|上课|睡觉|跑步|买东西|工作|学习|约会|聚餐|旅行|拍照|跳舞|唱歌|健身|游泳|打球|开车|坐车|等车|排队|看书|写字|画画|做饭|洗衣服|晾衣服|晒太阳|淋雨|淋雪|吹风|喝咖啡|吃饭|购物|看电影|运动|练功|修炼|执行任务|潜伏|接头|跟踪|逃跑|追逐|对峙|谈判|交易|汇合)/,
  )
  if (sceneMatch?.[1]) {
    return sceneMatch[1]
  }

  const keywordMatch = normalized.match(
    /食堂|教室|宿舍|操场|商场|餐厅|酒店|咖啡馆|咖啡厅|图书馆|地铁站|公交站|飞机场|火车站|医院|银行|超市|便利店|公园|森林|海边|海滩|山上|山下|河边|湖边|桥上|桥头|街头|巷子|弄堂|办公室|公司|家里|家|天台|阳台|花园|庭院|厨房|卫生间|浴室|卧室|客厅|车库|仓库|走廊|楼梯|电梯|T台|t台|秀场|舞台|摄影棚|演播室|会议室|教室|实验室|厂房|工地|码头|港口|边境|哨所|加油站|高速|隧道|地下通道|屋顶|阁楼|地下室|后院|前院|门廊|大厅|包厢|卡座|吧台|露台|拳馆|道场|训练场|擂台|屋顶|天台|巷口|巷尾|街道|马路|广场|十字路口|天桥|地下铁|候机楼|月台|站台上/,
  )
  if (keywordMatch?.[0]) {
    return keywordMatch[0]
  }

  const generalMatch = normalized.match(/在([^，。！？\s]{2,10})/)
  if (generalMatch?.[1]) {
    return generalMatch[1]
  }

  return '日常生活场景'
}

export function extractShowcaseSubject(story: string): string {
  const keywordMatch = story.match(/黑衣女特工|女特工|男特工|特工|模特|舞者|战士|少年|少女|女生|男生|女孩|男孩|角色|主角/)
  if (keywordMatch?.[0]) {
    return keywordMatch[0]
  }

  const firstSegment = story
    .split(/[，。！？]/)
    .map((segment) => segment.trim())
    .find(Boolean)

  return firstSegment?.slice(0, 12) || '主角'
}

export function extractShowcaseAction(story: string): string {
  const segments = story
    .split(/[，。！？]/)
    .map((segment) => segment.trim())
    .filter(Boolean)
  const actionSegment = segments.find((segment) => /走|走来|行进|转身|回头|拔枪|出招|摆姿|定格|展示|停步|挥手|甩衣|抬手|压枪/.test(segment))

  if (!actionSegment) {
    return '完成一次最有辨识度的标志动作'
  }

  return actionSegment.startsWith('在')
    ? `完成${actionSegment}`
    : actionSegment
}

export function extractShowcaseEnding(story: string): string {
  const segments = story
    .split(/[，。！？]/)
    .map((segment) => segment.trim())
    .filter(Boolean)
  const endingSegment = [...segments].reverse().find((segment) => /最后|收尾|定格|停在|眼神|收势|压枪|回头/.test(segment))

  if (!endingSegment) {
    return '最后停在最有记忆点的定格姿态上'
  }

  if (/停在|定格|收尾/.test(endingSegment)) {
    return endingSegment
  }

  return `最后停在${endingSegment}的定格姿态上`
}

export function getStagePool(templateMode: string | undefined, shotCount: number): readonly string[] {
  if (!isCharacterShowcaseTemplate(templateMode)) {
    return SHORT_DRAMA_STAGE_POOL
  }

  return shotCount >= 6
    ? CHARACTER_SHOWCASE_STAGE_POOL_SIX
    : CHARACTER_SHOWCASE_STAGE_POOL_FOUR
}

export function getShortDramaDefaultBeats(adjustment?: string): string[] {
  switch (adjustment) {
    case 'more_drama':
      return [
        '主角进入场景并带出压抑或隐忍状态',
        '主要角色互动里埋下关系张力',
        '冲突被挑明并迅速升级',
        '情绪被进一步推高到临界点',
        '矛盾爆发并带来结果变化',
        '停在最有戏剧记忆点的结尾瞬间',
      ]
    case 'faster':
      return [
        '开场直接抛出事件和当前困境',
        '角色立刻作出反应并推动剧情',
        '阻碍或冲突迅速压上来',
        '局势在短时间内继续升级',
        '结果变化迅速落下',
        '停在干脆利落的结尾瞬间',
      ]
    case 'twist_ending':
      return [
        '主角进入场景并建立当前目标',
        '主要角色互动推进表面剧情',
        '冲突或误会逐步形成',
        '情绪被推到用户以为要结束的位置',
        '突然出现明确反转或真相变化',
        '停在带意外感的结尾结果上',
      ]
    case 'stronger_characters':
      return [
        '主角出场就带出鲜明状态和态度',
        '另一角色进入并形成明显人物反差',
        '双方互动里暴露各自动机',
        '冲突让人物性格进一步放大',
        '关键选择体现角色差异和成长',
        '停在最能记住人物的结尾瞬间',
      ]
    default:
      return [
        '主角进入场景并建立当前状态',
        '主要角色开始互动并带出目标',
        '冲突或阻碍逐步出现',
        '情绪被进一步推高',
        '出现明确转折或结果变化',
        '停在最有记忆点的结尾瞬间',
      ]
  }
}

const ADJUSTMENT_INSTRUCTIONS_ZH: Record<string, string> = {
  more_drama: '让主体亮相更抓人，整体气场更强',
  faster: '减少铺垫，更快进入走位和动作，让镜头更利落',
  twist_ending: '让最后一镜更有记忆点，收尾要停得更帅更有停顿',
  stronger_characters: '让主体更有辨识度，姿态、服装和眼神特征更鲜明',
}

const ADJUSTMENT_INSTRUCTIONS_EN: Record<string, string> = {
  more_drama: 'make the subject entrance more striking and the overall presence stronger',
  faster: 'cut the setup, move into movement and action sooner, and keep the shots crisp',
  twist_ending: 'give the final shot a stronger memory point with a clearer, more confident pause',
  stronger_characters: 'make the subject more recognisable with sharper pose, wardrobe and gaze',
}

export function getAdjustmentInstruction(adjustment?: string, locale: PromptLocale = 'zh'): string | null {
  if (!adjustment) {
    return null
  }
  const table = locale === 'en' ? ADJUSTMENT_INSTRUCTIONS_EN : ADJUSTMENT_INSTRUCTIONS_ZH
  return table[adjustment] ?? null
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}