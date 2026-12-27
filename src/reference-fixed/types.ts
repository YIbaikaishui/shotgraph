import type { ShortDramaReferenceSegment } from '../short-drama/types'
import type { PromptOptions } from '../shared/prompt-options'
import type { ReferenceFixedPromptPlannerInput } from '../shared/workflow-types'

export interface PrepareReferenceFixedInput {
  userId: string
  story: string
  referenceVideoUrl: string
  selectedModel: string
  preferredVideoResolution?: string
  selectedWindowStartMs?: number
  selectedWindowDurationMs?: number
  /** Brand name, prompt locale and title prefix used by prompt builders and title generation. */
  promptOptions?: PromptOptions
}

export interface ReferenceFixedDependencies {
  probeSourceVideo: (url: string) => Promise<{
    durationMs: number
    aspectRatio: string
  }>
  clipSegments: (
    url: string,
    segments: ShortDramaReferenceSegment[],
  ) => Promise<Array<ShortDramaReferenceSegment & { clipUrl?: string }>>
  buildSegmentPrompts: (input: ReferenceFixedPromptPlannerInput) => Promise<string[]>
  validateSelectedModel: (input: {
    modelId: string
    preferredVideoResolution?: string
  }) => void | Promise<void>
}

export interface ReferenceFixedSegment extends ShortDramaReferenceSegment {
  durationSeconds: number
}