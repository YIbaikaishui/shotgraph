import type { LlmMessage } from '../shared/base-types'
import type {
  ShortDramaPlanDependencyResult,
  ShortDramaPlanInput,
} from '../short-drama/types'
import {
  buildCharacterExtractionMessages,
  DENSE_FRAME_COUNT,
  parseCharacterExtractionResponse,
} from './character-extractor'
import { extractCharacterPortraits } from './portrait-extractor'
import { buildNewStoryMessages, parseNewStoryResponse } from './story-planner'

export interface PlanVideoInspiredDependencies {
  invokeStoryboardPlan: (messages: LlmMessage[]) => Promise<string>
  probeSourceVideo: (url: string) => Promise<{
    durationMs: number
    aspectRatio: string
  }>
  extractDenseFrames: (url: string, frameCount: number) => Promise<string[]>
  extractFrameAtTimestamps: (url: string, timestampsMs: number[]) => Promise<string[]>
  /** Optional bound on concurrent portrait extractions; defaults to 3. */
  portraitExtractionConcurrency?: number
}

export async function planVideoInspiredStory(
  input: ShortDramaPlanInput,
  dependencies: PlanVideoInspiredDependencies,
): Promise<ShortDramaPlanDependencyResult> {
  const referenceVideoUrl = input.referenceVideoUrl?.trim()
  if (!referenceVideoUrl) {
    throw new Error('视频灵感创作缺少 referenceVideoUrl')
  }

  const videoMetadata = await dependencies.probeSourceVideo(referenceVideoUrl)
  const frameUrls = await dependencies.extractDenseFrames(referenceVideoUrl, DENSE_FRAME_COUNT)

  const characterExtractionContent = await dependencies.invokeStoryboardPlan(
    buildCharacterExtractionMessages(frameUrls, input.promptOptions),
  )
  const { characters: rawCharacters, worldContext } = parseCharacterExtractionResponse(
    characterExtractionContent,
  )

  const characters = await extractCharacterPortraits(
    referenceVideoUrl,
    videoMetadata.durationMs,
    rawCharacters,
    frameUrls.length,
    { extractFrameAtTimestamps: dependencies.extractFrameAtTimestamps },
    dependencies.portraitExtractionConcurrency,
  )

  const newStoryContent = await dependencies.invokeStoryboardPlan(
    buildNewStoryMessages(input, characters, worldContext),
  )

  return parseNewStoryResponse(newStoryContent, input, characters)
}