import type { LlmMessage } from '../shared/base-types'
import {
  asRecordArray,
  extractJsonObject,
} from '../shared/llm-utils'
import { resolvePromptOptions, type PromptOptions } from '../shared/prompt-options'
import type { ShortDramaReferenceCharacter } from '../short-drama/types'

const DENSE_FRAME_COUNT = 15

export { DENSE_FRAME_COUNT }

export interface CharacterExtractionResult {
  characters: ShortDramaReferenceCharacter[]
  worldContext: string
}

export function buildCharacterExtractionMessages(
  frameUrls: string[],
  promptOptions?: PromptOptions,
): LlmMessage[] {
  const { brandName, locale } = resolvePromptOptions(promptOptions)
  const frameCount = frameUrls.length

  const systemText = locale === 'en'
    ? [
        `You are ${brandName}'s video character extraction assistant.`,
        'Your task is to identify every recurring character in the video frames and return structured character profiles.',
        'Inspect every frame carefully and find all recurring characters (people, animals and virtual personas all count).',
        'For each character, describe the appearance in as much detail as possible so a downstream image model can reproduce the character.',
        'Return JSON only — no markdown, no explanations.',
      ].join('\n')
    : [
        `你是 ${brandName} 的视频角色分离助手。`,
        '你的任务是从视频帧中识别所有出现的角色，并输出结构化的角色档案。',
        '必须仔细观察每一帧，识别所有反复出现的角色（人物、动物、虚拟形象均可）。',
        '对每个角色，输出尽可能详细的外貌描述，确保后续 AI 绘图能还原该角色。',
        '只返回 JSON，不要 markdown，不要解释。',
      ].join('\n')

  const userText = locale === 'en'
    ? [
        `Below are ${frameCount} frames sampled evenly from one video.`,
        'Identify every recurring character and return this JSON structure:',
        '{',
        '  "characters": [',
        '    {',
        '      "id": "character-1",',
        '      "name": "character name or alias (use an appearance-based alias when the name is unknown)",',
        '      "appearance": "detailed face, build, skin tone and age range",',
        '      "outfit": "detailed wardrobe (colours, cut, accessories)",',
        '      "hairstyle": "detailed hair (length, colour, styling)",',
        '      "personality": "personality tags inferred from the frames (calm, lively, cold, ...)",',
        '      "relation": "relationship to the other characters, if any",',
        '      "bestFrameIndices": [0, 3, 7]  // 0-based indices of the clearest, most complete frames of this character',
        '    }',
        '  ],',
        '  "worldContext": "short description of the overall world / setting / style of the video"',
        '}',
        '',
        'Requirements:',
        '- bestFrameIndices picks frames where the face is sharpest, the body is most complete and occlusion is minimal',
        '- pick at least 2 and at most 4 frames per character',
        '- appearance must be detailed enough for an image model to reproduce the character',
        '- when wardrobe changes across frames, use the outfit that appears most often',
      ].join('\n')
    : [
        `以下是从一段视频中均匀抽取的 ${frameCount} 帧画面。`,
        '请识别视频中所有反复出现的角色，并输出以下 JSON 结构：',
        '{',
        '  "characters": [',
        '    {',
        '      "id": "character-1",',
        '      "name": "角色名或代号（如无法确定名字用外貌特征代称）",',
        '      "appearance": "五官、体型、肤色、年龄段的详细描述",',
        '      "outfit": "服装的详细描述（颜色、款式、配饰）",',
        '      "hairstyle": "发型的详细描述（长短、颜色、造型）",',
        '      "personality": "从画面推断的性格标签（如沉稳、活泼、冷酷）",',
        '      "relation": "与其他角色的关系（如有）",',
        '      "bestFrameIndices": [0, 3, 7]  // 该角色出现最清晰、最完整的帧索引（0-based）',
        '    }',
        '  ],',
        '  "worldContext": "视频的整体世界观/背景/风格的简要描述"',
        '}',
        '',
        '要求：',
        '- bestFrameIndices 选择角色面部最清晰、身体最完整、遮挡最少的帧',
        '- 每个角色至少选 2 帧，最多 4 帧',
        '- appearance 描述要足够详细，使 AI 绘图模型能还原该角色',
        '- 如果角色在不同帧中服装不同，以出现次数最多的服装为准',
      ].join('\n')

  return [
    {
      role: 'system',
      content: systemText,
    },
    {
      role: 'user',
      content: [
        {
          type: 'text' as const,
          text: userText,
        },
        ...frameUrls.map((url) => ({
          type: 'image_url' as const,
          image_url: { url },
        })),
      ],
    },
  ]
}

export function parseCharacterExtractionResponse(content: string): CharacterExtractionResult {
  const parsed = extractJsonObject(content)
  const rawCharacters = asRecordArray(parsed.characters)

  const characters = rawCharacters
    .map((raw, index) => {
      const name = readString(raw, 'name')
      if (!name) return null

      return {
        id: readString(raw, 'id') ?? `character-${index + 1}`,
        name,
        appearance: readString(raw, 'appearance'),
        outfit: readString(raw, 'outfit'),
        hairstyle: readString(raw, 'hairstyle'),
        personality: readString(raw, 'personality'),
        relation: readString(raw, 'relation'),
        bestFrameIndices: normalizeFrameIndices(raw.bestFrameIndices),
      }
    })
    .filter((c): c is NonNullable<typeof c> => c !== null)

  const worldContext = readString(parsed, 'worldContext') ?? ''

  return { characters, worldContext }
}

function normalizeFrameIndices(value: unknown): number[] {
  if (!Array.isArray(value)) return [0]
  const indices = value
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .map((v) => Math.round(v))
  return indices.length > 0 ? [...new Set(indices)].slice(0, 4) : [0]
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}
