import type {
  StoryboardAspectRatio,
  StoryboardBeatType,
} from './base-types'
import { resolvePromptOptions, type PromptOptions } from './prompt-options'

export const DEFAULT_SHORT_DRAMA_ASPECT_RATIO: StoryboardAspectRatio = '9:16'

export const STORYBOARD_ASPECT_RATIOS: readonly StoryboardAspectRatio[] = [
  '16:9',
  '9:16',
  '1:1',
  '4:3',
  '3:4',
  '21:9',
]

export function normalizeAspectRatio(value?: string): StoryboardAspectRatio {
  const normalized = value?.trim()
  if (normalized && (STORYBOARD_ASPECT_RATIOS as readonly string[]).includes(normalized)) {
    return normalized as StoryboardAspectRatio
  }

  return DEFAULT_SHORT_DRAMA_ASPECT_RATIO
}

/**
 * Default workflow title prefix for the built-in brand. Prefer passing `PromptOptions`
 * (`{ brandName, titlePrefix }`) to the title builders when embedding shotgraph.
 */
export const DEFAULT_SHORT_DRAMA_TITLE_PREFIX = 'Shotgraph - '
export const DEFAULT_REFERENCE_FIXED_TITLE_PREFIX = 'Shotgraph - '

export type TitleOptions = Pick<PromptOptions, 'brandName' | 'titlePrefix' | 'locale'>

export function buildWorkflowTitle(source?: string, options?: TitleOptions): string {
  const resolved = resolvePromptOptions(options)
  const fallback = resolved.locale === 'en' ? 'Untitled story' : '未命名主题'
  const normalized = source?.trim() || fallback
  return `${resolved.titlePrefix}${normalized.slice(0, 24).trim()}`
}

export function buildReferenceFixedWorkflowTitle(story: string, options?: TitleOptions): string {
  const resolved = resolvePromptOptions(options)
  const fallback = resolved.locale === 'en' ? 'Untitled reference edit' : '未命名参考成片'
  const normalized = story.trim() || fallback
  return `${resolved.titlePrefix}${normalized.slice(0, 24).trim()}`
}

export function resolveBeatType(index: number, shotCount: number): StoryboardBeatType {
  if (shotCount <= 1 || index === 0) {
    return 'opening'
  }

  if (index === shotCount - 1) {
    return 'ending'
  }

  if (index === shotCount - 2) {
    return 'climax'
  }

  return 'build_up'
}

export function resolveEmotionFallback(index: number, shotCount: number): string {
  if (index === 0) {
    return '状态建立'
  }

  if (index === shotCount - 1) {
    return '余韵收住'
  }

  if (index === shotCount - 2) {
    return '张力拉满'
  }

  return '自然推进'
}

export function formatMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}
