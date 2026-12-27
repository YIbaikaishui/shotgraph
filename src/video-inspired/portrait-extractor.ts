import type { ShortDramaReferenceCharacter } from '../short-drama/types'

export interface PortraitExtractionDependencies {
  extractFrameAtTimestamps: (
    url: string,
    timestampsMs: number[],
  ) => Promise<string[]>
}

export async function extractCharacterPortraits(
  videoUrl: string,
  videoDurationMs: number,
  characters: ShortDramaReferenceCharacter[],
  frameCount: number,
  dependencies: PortraitExtractionDependencies,
  concurrency = 3,
): Promise<ShortDramaReferenceCharacter[]> {
  if (characters.length === 0) return []

  const results = new Array<ShortDramaReferenceCharacter>(characters.length)
  const limit = Math.min(Math.max(Math.floor(concurrency), 1), characters.length)
  let nextIndex = 0

  // 角色之间按有界并发抽帧，避免逐个串行拖慢整体耗时
  async function worker(): Promise<void> {
    while (nextIndex < characters.length) {
      const index = nextIndex
      nextIndex += 1
      const character = characters[index]!

      const timestamps = resolveTimestampsFromIndices(
        character.bestFrameIndices ?? [0],
        videoDurationMs,
        frameCount,
      )
      const maxPortraits = Math.min(2, timestamps.length)
      const selectedTimestamps = timestamps.slice(0, maxPortraits)

      try {
        const portraitUrls = await dependencies.extractFrameAtTimestamps(
          videoUrl,
          selectedTimestamps,
        )
        results[index] = { ...character, portraitUrls }
      } catch {
        results[index] = { ...character, portraitUrls: [] }
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, worker))

  return results
}

function resolveTimestampsFromIndices(
  frameIndices: number[],
  videoDurationMs: number,
  totalFrameCount: number,
): number[] {
  if (totalFrameCount <= 0 || videoDurationMs <= 0) return [0]

  return frameIndices
    .map((index) => {
      const ratio = (index + 1) / (totalFrameCount + 1)
      return Math.round(videoDurationMs * ratio)
    })
    .filter((ms) => ms >= 0 && ms <= videoDurationMs)
    .sort((a, b) => a - b)
}