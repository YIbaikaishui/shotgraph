import { assertCondition } from '../shared/errors'
import type { ReferenceFixedWindow } from '../shared/workflow-types'
import {
  buildReferenceFixedWorkflowTitle,
  formatMs,
  resolveBeatType,
  resolveEmotionFallback,
} from '../shared/storyboard-helpers'
import type { ReferenceFixedSegment } from './types'

export {
  buildReferenceFixedWorkflowTitle,
  formatMs,
  resolveBeatType,
  resolveEmotionFallback,
}

export const MAX_REFERENCE_FIXED_SEGMENT_SECONDS = 5
export const MIN_REFERENCE_FIXED_SEGMENT_SECONDS = 2

export function resolveReferenceFixedWindow(
  sourceDurationMs: number,
  selectedWindowStartMs?: number,
  selectedWindowDurationMs?: number,
): ReferenceFixedWindow {
  // 用户未指定窗口时，默认覆盖整条视频
  if (selectedWindowStartMs === undefined || selectedWindowDurationMs === undefined) {
    return {
      startMs: 0,
      durationMs: sourceDurationMs,
    }
  }

  const startMs = Math.max(0, Math.floor(selectedWindowStartMs))
  const durationMs = Math.max(1, Math.floor(selectedWindowDurationMs))
  const endMs = startMs + durationMs
  assertCondition(
    endMs <= sourceDurationMs,
    'REFERENCE_WINDOW_OUT_OF_RANGE',
    '参考视频窗口超出了源视频时长',
  )

  return {
    startMs,
    durationMs,
  }
}

export function buildReferenceFixedSegmentDurations(totalSeconds: number): number[] {
  assertCondition(totalSeconds >= MIN_REFERENCE_FIXED_SEGMENT_SECONDS, 'REFERENCE_WINDOW_TOO_SHORT', '参考视频窗口至少需要 2 秒')

  if (totalSeconds <= MAX_REFERENCE_FIXED_SEGMENT_SECONDS) {
    return [totalSeconds]
  }

  const fullSegments = Math.floor(totalSeconds / MAX_REFERENCE_FIXED_SEGMENT_SECONDS)
  const remainder = totalSeconds % MAX_REFERENCE_FIXED_SEGMENT_SECONDS

  if (remainder === 0) {
    return Array.from({ length: fullSegments }, () => MAX_REFERENCE_FIXED_SEGMENT_SECONDS)
  }

  if (remainder >= MIN_REFERENCE_FIXED_SEGMENT_SECONDS) {
    return [
      ...Array.from({ length: fullSegments }, () => MAX_REFERENCE_FIXED_SEGMENT_SECONDS),
      remainder,
    ]
  }

  assertCondition(fullSegments >= 1, 'REFERENCE_SEGMENT_INVALID', '参考视频窗口不足以切成合法片段，请重新选择')
  return [
    ...Array.from({ length: fullSegments - 1 }, () => MAX_REFERENCE_FIXED_SEGMENT_SECONDS),
    3,
    3,
  ]
}

export function buildReferenceFixedSegments(
  sourceVideoUrl: string,
  window: ReferenceFixedWindow,
): ReferenceFixedSegment[] {
  const normalizedSourceVideoUrl = sourceVideoUrl.trim()
  const totalSeconds = Math.max(MIN_REFERENCE_FIXED_SEGMENT_SECONDS, Math.round(window.durationMs / 1000))
  const durations = buildReferenceFixedSegmentDurations(totalSeconds)
  const segments: ReferenceFixedSegment[] = []
  let cursorMs = window.startMs

  durations.forEach((durationSeconds, index) => {
    const startMs = cursorMs
    const endMs = startMs + durationSeconds * 1000
    cursorMs = endMs
    segments.push({
      sourceVideoUrl: normalizedSourceVideoUrl,
      startMs,
      endMs,
      durationSeconds,
      reason: `固定模板第 ${index + 1} 段，保留这一段原片的镜头运动、节奏和停顿感`,
    })
  })

  return segments
}