import type {
  StoryboardBeat,
  StoryboardProject,
  StoryboardShot,
  PreparedWorkflowDraft,
} from '../shared/workflow-types'
import type { BuildReferenceFixedWorkflowDraftInput } from '../shared/workflow-types'
import type { PrepareReferenceFixedInput, ReferenceFixedDependencies, ReferenceFixedSegment } from './types'
import {
  buildReferenceFixedSegments,
  buildReferenceFixedWorkflowTitle,
  formatMs,
  resolveBeatType,
  resolveReferenceFixedWindow,
  resolveEmotionFallback,
} from './helpers'

export function buildReferenceFixedBeats(segmentCount: number): StoryboardBeat[] {
  return Array.from({ length: segmentCount }, (_, index) => ({
    id: `beat-${index + 1}`,
    type: resolveBeatType(index, segmentCount),
    title: `第 ${index + 1} 段`,
    summary: `沿用参考成片第 ${index + 1} 段的镜头推进与停顿节奏`,
    sortOrder: index,
  }))
}

export function buildReferenceFixedProject(
  input: PrepareReferenceFixedInput,
  aspectRatio: string,
  targetDuration: number,
  window: { startMs: number; durationMs: number },
): StoryboardProject {
  return {
    projectType: 'short_drama',
    workflowMode: 'ai_short_reference_fixed',
    concept: input.story.trim(),
    targetDuration,
    aspectRatio: aspectRatio as StoryboardProject['aspectRatio'],
    storyOutline: `参考改编窗口：${formatMs(window.startMs)} - ${formatMs(window.startMs + window.durationMs)}`,
    preferredVideoModel: input.selectedModel.trim(),
    preferredVideoResolution: input.preferredVideoResolution?.trim() || undefined,
    referenceVideoUrl: input.referenceVideoUrl.trim(),
    selectedWindowStartMs: window.startMs,
    selectedWindowDurationMs: window.durationMs,
  }
}

export function buildReferenceFixedShots(
  story: string,
  selectedModel: string,
  prompts: string[],
  segments: ReferenceFixedSegment[],
  beats: StoryboardBeat[],
): StoryboardShot[] {
  return segments.map((segment, index) => ({
    id: `shot-${index + 1}`,
    title: beats[index]?.title ?? `第 ${index + 1} 段`,
    beatType: beats[index]?.type ?? resolveBeatType(index, segments.length),
    duration: segment.durationSeconds,
    scene: `沿用参考成片第 ${index + 1} 段的场面调度`,
    action: '保留对应时间段的镜头运动与停顿感，并按改写要求重做主体和动作',
    emotion: resolveEmotionFallback(index, segments.length),
    camera: '保留原片对应时段的镜头运动',
    promptDraft: prompts[index]?.trim() || [
      '保留原片对应时间段的镜头运动、节奏和停顿感。',
      `按以下要求改写主体和内容：${story.trim()}。`,
      `当前处理第 ${index + 1} 段，时长 ${segment.durationSeconds} 秒。`,
      '要求主体明确、动作连贯，不要字幕、水印、贴纸、logo 和多余文字。',
    ].join(' '),
    preferredVideoModel: selectedModel,
    referenceSegment: {
      sourceVideoUrl: segment.sourceVideoUrl,
      startMs: segment.startMs,
      endMs: segment.endMs,
      clipUrl: segment.clipUrl,
      reason: segment.reason,
    },
    characterIds: [],
    linkedNodeIds: [],
    status: 'ready',
  }))
}

export function buildReferenceFixedWorkflowDraftFromPreparedParts(input: BuildReferenceFixedWorkflowDraftInput): PreparedWorkflowDraft {
  const beats = buildReferenceFixedBeats(input.segments.length)
  const shots = buildReferenceFixedShots(
    input.story,
    input.selectedModel,
    input.prompts,
    input.segments,
    beats,
  )
  const project = buildReferenceFixedProject(
    {
      userId: '',
      story: input.story,
      referenceVideoUrl: input.referenceVideoUrl,
      selectedModel: input.selectedModel,
      preferredVideoResolution: input.preferredVideoResolution,
      selectedWindowStartMs: input.window.startMs,
      selectedWindowDurationMs: input.window.durationMs,
    },
    input.aspectRatio,
    shots.reduce((sum, shot) => sum + shot.duration, 0),
    input.window,
  )

  return {
    workflowDraft: {
      title: buildReferenceFixedWorkflowTitle(input.story, input.promptOptions),
      description: input.story.trim(),
      project,
      beats,
      shots,
      characters: [],
    },
    startCommand: {
      mode: 'create_and_start',
    },
  }
}

export async function prepareReferenceFixedWorkflowDraft(
  input: PrepareReferenceFixedInput,
  dependencies: ReferenceFixedDependencies,
): Promise<PreparedWorkflowDraft> {
  const preferredVideoResolution = input.preferredVideoResolution?.trim() || undefined
  const normalizedSelectedModel = input.selectedModel.trim()
  await dependencies.validateSelectedModel({
    modelId: normalizedSelectedModel,
    preferredVideoResolution,
  })

  const metadata = await dependencies.probeSourceVideo(input.referenceVideoUrl)
  const window = resolveReferenceFixedWindow(
    metadata.durationMs,
    input.selectedWindowStartMs,
    input.selectedWindowDurationMs,
  )
  const segments = buildReferenceFixedSegments(input.referenceVideoUrl, window)
  const prompts = await dependencies.buildSegmentPrompts({
    story: input.story,
    aspectRatio: metadata.aspectRatio,
    segmentCount: segments.length,
    segments: segments.map((segment, index) => ({
      index,
      startMs: segment.startMs,
      endMs: segment.endMs,
      durationSeconds: segment.durationSeconds,
    })),
  })
  const clippedSegments = await dependencies.clipSegments(input.referenceVideoUrl, segments)
  const preparedSegments: ReferenceFixedSegment[] = clippedSegments.map((segment, index) => ({
    ...segment,
    durationSeconds:
      segments[index]?.durationSeconds
      ?? Math.max(1, Math.round((segment.endMs - segment.startMs) / 1000)),
  }))

  return buildReferenceFixedWorkflowDraftFromPreparedParts({
    story: input.story,
    selectedModel: normalizedSelectedModel,
    preferredVideoResolution,
    referenceVideoUrl: input.referenceVideoUrl,
    aspectRatio: metadata.aspectRatio,
    window,
    prompts,
    segments: preparedSegments,
    promptOptions: input.promptOptions,
  })
}