import type {
  ShortDramaPlanDependencyResult,
  ShortDramaReferenceSegment,
} from '../short-drama/types'
import type { ReferenceFixedSegment } from '../reference-fixed/types'

const MAX_REFERENCE_EDIT_SEGMENT_SECONDS = 5
const MIN_REFERENCE_EDIT_SEGMENT_SECONDS = 2

export function planReferenceSegmentsFromDuration(
  sourceVideoUrl: string,
  sourceDurationMs: number,
): ReferenceFixedSegment[] {
  const normalizedSourceVideoUrl = sourceVideoUrl.trim()
  const totalSeconds = Math.max(
    MIN_REFERENCE_EDIT_SEGMENT_SECONDS,
    Math.round(sourceDurationMs / 1000),
  )
  const durations = buildSegmentDurations(totalSeconds)
  const segments: ReferenceFixedSegment[] = []
  let cursorMs = 0

  durations.forEach((durationSeconds, index) => {
    const startMs = cursorMs
    const endMs = startMs + durationSeconds * 1000
    cursorMs = endMs
    segments.push({
      sourceVideoUrl: normalizedSourceVideoUrl,
      startMs,
      endMs,
      durationSeconds,
      reason: buildSegmentReason(index, durations.length),
    })
  })

  return segments
}

export function planReferenceSegmentsForShotPlan(
  sourceVideoUrl: string,
  plan: Pick<ShortDramaPlanDependencyResult, 'shotPlan' | 'shotDuration' | 'targetDuration'>,
): ShortDramaReferenceSegment[] {
  const normalizedSourceVideoUrl = sourceVideoUrl.trim()
  const segmentDurationMs = Math.max(1, plan.shotDuration) * 1000

  return plan.shotPlan.map((shot, index) => {
    const startMs = index * segmentDurationMs
    const endMs = startMs + segmentDurationMs

    return {
      sourceVideoUrl: normalizedSourceVideoUrl,
      startMs,
      endMs,
      reason: `按第 ${index + 1} 段镜头时长连续切分参考视频，对应「${shot.stage.trim() || `镜头 ${index + 1}`}」`,
    }
  })
}

function buildSegmentDurations(totalSeconds: number): number[] {
  if (totalSeconds <= MAX_REFERENCE_EDIT_SEGMENT_SECONDS) {
    return [totalSeconds]
  }

  const fullSegments = Math.floor(totalSeconds / MAX_REFERENCE_EDIT_SEGMENT_SECONDS)
  const remainder = totalSeconds % MAX_REFERENCE_EDIT_SEGMENT_SECONDS

  if (remainder === 0) {
    return Array.from({ length: fullSegments }, () => MAX_REFERENCE_EDIT_SEGMENT_SECONDS)
  }

  if (remainder >= MIN_REFERENCE_EDIT_SEGMENT_SECONDS) {
    return [
      ...Array.from({ length: fullSegments }, () => MAX_REFERENCE_EDIT_SEGMENT_SECONDS),
      remainder,
    ]
  }

  if (fullSegments < 1) {
    return [MIN_REFERENCE_EDIT_SEGMENT_SECONDS]
  }

  return [
    ...Array.from({ length: fullSegments - 1 }, () => MAX_REFERENCE_EDIT_SEGMENT_SECONDS),
    3,
    3,
  ]
}

function buildSegmentReason(index: number, total: number): string {
  if (total <= 1) {
    return '保留整段原片的主体运动、镜头节奏和收尾停顿'
  }

  if (index === 0) {
    return '保留原片开场亮相与镜头建立节奏'
  }

  if (index === total - 1) {
    return '保留原片收尾停顿与结尾落点'
  }

  if (index === total - 2) {
    return '保留原片高潮动作与情绪抬升位置'
  }

  return '保留原片中段推进、走位和镜头衔接节奏'
}