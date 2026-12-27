import type { LlmMessage } from '../shared/base-types'
import {
  asRecord,
  asRecordArray,
  extractJsonObject,
  toTrimmedStringArray,
} from '../shared/llm-utils'
import { ShotgraphError, PLOT_PARSE_FAILED } from '../shared/errors'
import { resolvePromptOptions, type PromptOptions } from '../shared/prompt-options'

export { PLOT_PARSE_FAILED }

export interface PlotParserWindow {
  startMs: number
  durationMs: number
}

export interface PlotParserCharacter {
  id: string
  name: string
  summary?: string
  appearance?: string
  outfit?: string
  hairstyle?: string
  relation?: string
}

export interface PlotParserSegment {
  index: number
  startMs: number
  endMs: number
  summary: string
  action: string
  emotion?: string
  camera?: string
  endingBeat?: string
  characterIds: string[]
  editableSubject?: string
  editableScene?: string
  editableAction?: string
  keepElements?: string[]
  editGoal?: string
  /** Render prompt fed straight to the video model: source-structure understanding + rewrite intent. */
  renderPrompt?: string
  /** Rewrite instruction for this segment: which part of the source footage to change. */
  editInstruction?: string
  /** Source-footage analysis: which shot structure is preserved. */
  sourceSummary?: string
}

export interface PlotParseResult {
  totalDurationMs: number
  overallSummary: string
  characters: PlotParserCharacter[]
  segments: PlotParserSegment[]
  relationshipSummary?: string
  rhythmSummary?: string
  endingBeat?: string
  keepRules?: string[]
  replaceIntent?: string
}

export interface PlotParserInput {
  videoUrl: string
  window: PlotParserWindow
  story: string
  replaceIntent: string
  aspectRatio?: string
  promptOptions?: PromptOptions
}

export interface PlotParserDependencies {
  /**
   * Multimodal LLM call that accepts a `video_url` content part pointing at a public video URL.
   * Failures are surfaced to the caller; this function does not retry internally.
   */
  invoke: (messages: LlmMessage[]) => Promise<string>
}

const MIN_SEGMENT_COUNT = 3
const MAX_SEGMENT_COUNT = 12
const MIN_SEGMENT_DURATION_MS = 1000

export async function parseReferenceVideoPlot(
  input: PlotParserInput,
  dependencies: PlotParserDependencies,
): Promise<PlotParseResult> {
  const videoUrl = input.videoUrl.trim()
  if (!videoUrl) {
    throw new PlotParserError('参考视频链接为空')
  }

  const content = await dependencies.invoke(buildMessages(input, videoUrl))
  return parseResponse(content, input.window, videoUrl)
}

export function buildMessages(
  input: PlotParserInput,
  videoUrl: string,
): LlmMessage[] {
  const { brandName, locale } = resolvePromptOptions(input.promptOptions)
  const windowStartMs = input.window.startMs
  const windowEndMs = input.window.startMs + input.window.durationMs

  if (locale === 'en') {
    return [
      {
        role: 'system',
        content: [
          `You are ${brandName}'s reference-video plot analysis and video-edit planning assistant.`,
          'You have two jobs:',
          '1) Split the whole reference video into natural story / scene segments with structured details per segment.',
          '2) Generate a renderPrompt for each segment that can be fed directly to a video editing model. It must combine the source shot structure (what is kept), the user rewrite request (what is replaced), and style / cast / camera requirements.',
          'Watch the whole video first, then split by story beats or scene / subject changes — not by fixed time slices.',
          `Time ranges must be integer milliseconds and must cover the selected window exactly (from ${windowStartMs}ms to ${windowEndMs}ms).`,
          `Segments must not overlap and must cover the window completely (first startMs = ${windowStartMs}, last endMs = ${windowEndMs}).`,
          'Each segment is at least 1 second; at most 12 segments.',
          'renderPrompt must read like a production video prompt: concrete and executable, covering scene / action / cast / emotion / camera / quality / style.',
          'sourceSummary must honestly describe the source shot structure; editInstruction must state exactly what to replace and in which direction.',
          'Cast must be identified accurately and reflected in each segment: list only characters actually visible in that segment.',
          'Whole-video analysis (relationships, key rhythm, ending pause) must be summarised accurately to constrain generation.',
          'You must output the keep rules the user requires (keepRules) and a one-line replacement goal (replaceIntent).',
          'Return JSON only — no markdown, no explanations.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: [
              `Reference video URL: ${videoUrl}`,
              `Analyse the reference video, but only output segments inside the window from ${windowStartMs}ms to ${windowEndMs}ms; do not go outside the window.`,
              `User request: ${input.story.trim() || '(none)'}`,
              `Replacement goal: ${input.replaceIntent.trim() || input.story.trim() || '(none)'}`,
              `Aspect ratio: ${input.aspectRatio ?? '9:16'}`,
              'Return JSON with this schema:',
              '{',
              `  "totalDurationMs": window duration in milliseconds, must equal ${input.window.durationMs},`,
              '  "overallSummary": "what the whole video is about (one or two sentences)",',
              '  "characters": [',
              '    { "id": "character-1", "name": "character name", "summary": "short description", "appearance": "looks", "outfit": "wardrobe", "hairstyle": "hair", "relation": "relationship to the others" }',
              '  ],',
              '  "segments": [',
              '    {',
              '      "index": 0,',
              '      "startMs": 0,',
              '      "endMs": 8000,',
              '      "summary": "what happens in this segment (viewer perspective)",',
              '      "action": "what the subjects actually do",',
              '      "emotion": "dominant emotion",',
              '      "camera": "camera movement / push-in style",',
              '      "endingBeat": "where this segment ends",',
              '      "characterIds": ["character-1"],',
              '      "renderPrompt": "full prompt for the video model: the source shot structure kept, what is rewritten, scene / cast / action / emotion / camera / quality requirements",',
              '      "editInstruction": "concrete rewrite instruction for this segment: what to change and into what",',
              '      "sourceSummary": "what source shot structure is preserved in this segment"',
              '    }',
              '  ]',
              '  "relationshipSummary": "relationship summary from the plot analysis (1-2 sentences)",',
              '  "rhythmSummary": "overall rhythm: which segments are fast / slow / emotional peaks",',
              '  "endingBeat": "ending rhythm: abrupt, fading or held pause",',
              '  "keepRules": ["Keep the same character identity and facial features", "Keep the source camera rhythm and pauses"],',
              '  "replaceIntent": "one-line replacement goal: what in the source footage is replaced with what"',
              '}',
              `segments count must be between ${MIN_SEGMENT_COUNT} and ${MAX_SEGMENT_COUNT}.`,
              'renderPrompt must be concrete and directly usable as the video-edit model input.',
            ].join('\n'),
          },
          {
            type: 'video_url',
            video_url: { url: videoUrl },
          },
        ],
      },
    ]
  }

  return [
    {
      role: 'system',
      content: [
        `你是 ${brandName} 的参考视频剧情解析与视频编辑方案助手。`,
        '你的任务有两部分：',
        '1) 把整条参考视频按剧情/场景自然分段，并给出每段的结构化信息。',
        '2) 为每一段生成可直接用于视频编辑模型的 renderPrompt（渲染提示词），该提示词必须同时包含：对原片镜头结构的理解（保留了什么）、用户要求的改写内容（替换了什么）、以及画面风格/角色/运镜要求。',
        '请先把整条视频完整看一遍，再按"剧情推进"或"场景/主体变化"切段，而不是按固定时间机械切分。',
        `时间范围必须使用毫秒整数，且必须完整覆盖窗口的起止范围（${windowStartMs}ms 到 ${windowEndMs}ms）。`,
        `段与段之间无重叠，且完整覆盖窗口范围（首段 startMs 必须为 ${windowStartMs}，末段 endMs 必须等于 ${windowEndMs}ms）。`,
        '每段至少 1 秒，最多 12 段。',
        'renderPrompt 要写成像做视频生成 prompt 一样：具体、可执行，包含场景/动作/角色/情绪/运镜/画质/风格要求。',
        '源内容分析（sourceSummary）要诚实保留原片的镜头结构信息；改写指令（editInstruction）要明确替换的内容与改动方向。',
        '角色信息必须准确识别并落实在每段中，每段只能有该段实际出现的角色。',
        '整片的整体分析（角色关系、关键节奏、结尾停顿节奏）必须准确总结，用于约束各段的视频生成。',
        '必须输出用户要求保留的规则（keepRules）和替换目标的概括（replaceIntent）。',
        '只返回 JSON，不要 markdown，不要解释。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: [
            `参考视频公网 URL：${videoUrl}`,
            `请分析参考视频，但只输出窗口 ${windowStartMs}ms 到 ${windowEndMs}ms 范围内的分段，不要超出窗口范围。`,
            `用户原始要求：${input.story.trim() || '（无）'}`,
            `替换目标：${input.replaceIntent.trim() || input.story.trim() || '（无）'}`,
            `画幅：${input.aspectRatio ?? '9:16'}`,
            '请输出 JSON，schema 如下：',
            '{',
            `  "totalDurationMs": 窗口时长（毫秒），必须等于 ${input.window.durationMs},`,
            '  "overallSummary": "整条视频在讲什么（一两句话）",',
            '  "characters": [',
            '    { "id": "character-1", "name": "角色名", "summary": "角色简述", "appearance": "外观", "outfit": "服装", "hairstyle": "发型", "relation": "和其他角色的关系" }',
            '  ],',
            '  "segments": [',
            '    {',
            '      "index": 0,',
            '      "startMs": 0,',
            '      "endMs": 8000,',
            '      "summary": "这一段讲了什么（用户视角）",',
            '      "action": "主体实际做了什么",',
            '      "emotion": "主情绪",',
            '      "camera": "镜头运动 / 推进方式",',
            '      "endingBeat": "这一段结尾落在哪",',
            '      "characterIds": ["character-1"],',
            '      "renderPrompt": "给视频生成模型的完整 prompt：原片这一段xxx镜头结构（保留），现在改为xxx（改写），场景/角色/动作/情绪/运镜/画质要求",',
            '      "editInstruction": "本段具体的修改要求：哪些要改、改成什么样",',
            '      "sourceSummary": "原片这段内容的镜头结构描述：保留了什么"',
            '    }',
            '  ]',
            '  "relationshipSummary": "剧情解析得出的角色关系总结（1-2句）",',
            '  "rhythmSummary": "整片的节奏特征总结：哪些段快/哪些段慢/情绪高点",',
            '  "endingBeat": "整片的结尾节奏特征：结尾是急收、渐弱还是留白",',
            '  "keepRules": ["必须保持同一人物身份和脸部特征不变", "保持原片镜头节奏和停顿感"],',
            '  "replaceIntent": "替换目标一句话概括：将原片中xxx替换为xxx"',
            '}',
            `segments 数量必须在 ${MIN_SEGMENT_COUNT} 到 ${MAX_SEGMENT_COUNT} 之间。`,
            'renderPrompt 必须具体可用，直接作为视频编辑模型的输入。',
          ].join('\n'),
        },
        {
          type: 'video_url',
          video_url: { url: videoUrl },
        },
      ],
    },
  ]
}

function parseResponse(
  content: string,
  window: PlotParserWindow,
  _videoUrl: string,
): PlotParseResult {
  let parsed: Record<string, unknown>
  try {
    parsed = extractJsonObject(content)
  } catch (error) {
    throw new PlotParserError(
      `剧情解析模型未返回合法 JSON：${(error as Error).message}`,
    )
  }

  const totalDurationMs = readNumber(parsed, 'totalDurationMs') ?? window.durationMs
  const overallSummary = readString(parsed, 'overallSummary')
  if (!overallSummary) {
    throw new PlotParserError('剧情解析结果缺少整片概要 originalVideoSummary')
  }

  const characters = normalizeCharacters(parsed.characters)
  if (characters.length === 0) {
    throw new PlotParserError('剧情解析结果未识别出任何稳定角色')
  }

  const rawSegments = asRecordArray(parsed.segments)
  if (rawSegments.length < MIN_SEGMENT_COUNT) {
    throw new PlotParserError(
      `剧情解析结果段数过少：${rawSegments.length}，最少需要 ${MIN_SEGMENT_COUNT} 段`,
    )
  }
  if (rawSegments.length > MAX_SEGMENT_COUNT) {
    throw new PlotParserError(
      `剧情解析结果段数过多：${rawSegments.length}，最多允许 ${MAX_SEGMENT_COUNT} 段`,
    )
  }

  const segments = rawSegments.map((segment, index) => {
    const startMs = readNumber(segment, 'startMs')
    const endMs = readNumber(segment, 'endMs')
    const summary = readString(segment, 'summary')
    const action = readString(segment, 'action')

    if (startMs === null || endMs === null) {
      throw new PlotParserError(`第 ${index + 1} 段缺少合法的时间范围 startMs/endMs`)
    }
    if (endMs - startMs < MIN_SEGMENT_DURATION_MS) {
      throw new PlotParserError(`第 ${index + 1} 段时长过短：${endMs - startMs}ms`)
    }
    if (!summary || !action) {
      throw new PlotParserError(`第 ${index + 1} 段缺少 summary 或 action 字段`)
    }

    return {
      index: typeof segment.index === 'number' ? segment.index : index,
      startMs,
      endMs,
      summary,
      action,
      emotion: readString(segment, 'emotion'),
      camera: readString(segment, 'camera'),
      endingBeat: readString(segment, 'endingBeat'),
      characterIds: toTrimmedStringArray(segment.characterIds),
      renderPrompt: readString(segment, 'renderPrompt'),
      editInstruction: readString(segment, 'editInstruction'),
      sourceSummary: readString(segment, 'sourceSummary'),
    }
  })

  const windowEndMs = window.startMs + window.durationMs
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index]!.endMs > windowEndMs) {
      throw new PlotParserError(
        `第 ${index + 1} 段时间范围 ${segments[index]!.startMs}-${segments[index]!.endMs}ms 超出窗口 ${window.startMs}-${windowEndMs}ms`,
      )
    }
  }

  for (let index = 1; index < segments.length; index += 1) {
    if (segments[index]!.startMs !== segments[index - 1]!.endMs) {
      throw new PlotParserError(
        `第 ${index + 1} 段时间不连续：上一段结尾 ${segments[index - 1]!.endMs}ms，本段起点 ${segments[index]!.startMs}ms`,
      )
    }
  }

  return {
    totalDurationMs,
    overallSummary,
    characters,
    segments,
    relationshipSummary: readString(parsed, 'relationshipSummary'),
    rhythmSummary: readString(parsed, 'rhythmSummary'),
    endingBeat: readString(parsed, 'endingBeat'),
    keepRules: toTrimmedStringArray(parsed.keepRules),
    replaceIntent: readString(parsed, 'replaceIntent'),
  }
}

function normalizeCharacters(value: unknown): PlotParserCharacter[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value.reduce<PlotParserCharacter[]>((characters, item, index) => {
    const record = asRecord(item)
    if (!record) {
      return characters
    }
    const name = readString(record, 'name')
    if (!name) {
      return characters
    }
    characters.push({
      id: readString(record, 'id') ?? `character-${index + 1}`,
      name,
      summary: readString(record, 'summary'),
      appearance: readString(record, 'appearance'),
      outfit: readString(record, 'outfit'),
      hairstyle: readString(record, 'hairstyle'),
      relation: readString(record, 'relation'),
    })
    return characters
  }, [])
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key]
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value)
  }
  if (typeof value === 'string') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return Math.round(parsed)
    }
  }
  return null
}

/** Thrown when the plot parser rejects a model response; `code` is always `PLOT_PARSE_FAILED`. */
export class PlotParserError extends ShotgraphError {
  constructor(message: string) {
    super(PLOT_PARSE_FAILED, message)
    this.name = 'PlotParserError'
  }
}
