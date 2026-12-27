import type {
  ShortDramaCreateShotInput,
  ShortDramaPlanDependencyResult,
  ShortDramaPlanInput,
  ShortDramaReferenceAnalysis,
  ShortDramaReferenceCharacter,
  ShortDramaReferenceSegmentBrief,
} from '../short-drama/types'
import type { LlmMessage } from '../shared/base-types'
import { resolveReferenceFixedWindow } from '../reference-fixed/helpers'
import { parseReferenceVideoPlot, type PlotParseResult } from './plot-parser'

const DEFAULT_LOCKED_IDENTITY_POLICY = 'keep-face-and-identity' as const
const DEFAULT_OUTFIT_POLICY = 'change-if-requested' as const
const DEFAULT_HAIRSTYLE_POLICY = 'change-if-requested' as const
const SEGMENT_STAGE_POOL = [
  '亮相镜头',
  '推进镜头',
  '动作镜头',
  '转折镜头',
  '情绪抬升',
  '记忆点收尾',
] as const

export async function planReferenceVideoEditShortDrama(
  input: ShortDramaPlanInput,
  dependencies: {
    invokePlotParse: (messages: LlmMessage[]) => Promise<string>
    probeSourceVideo: (url: string) => Promise<{
      durationMs: number
      aspectRatio: string
    }>
    clipSegments: (
      url: string,
      segments: Array<{ sourceVideoUrl: string; startMs: number; endMs: number; durationSeconds: number; reason?: string }>,
    ) => Promise<Array<{ sourceVideoUrl: string; startMs: number; endMs: number; clipUrl?: string; reason?: string }>>
  },
): Promise<ShortDramaPlanDependencyResult> {
  const referenceVideoUrl = input.referenceVideoUrl?.trim()
  if (!referenceVideoUrl) {
    throw new Error('参考视频改编规划缺少 referenceVideoUrl')
  }

  const videoMetadata = await dependencies.probeSourceVideo(referenceVideoUrl)
  const referenceWindow = resolveReferenceFixedWindow(
    videoMetadata.durationMs,
    input.selectedWindowStartMs,
    input.selectedWindowDurationMs,
  )

  // The multimodal LLM watches the whole window in one call and returns:
  //   segments + renderPrompt + referenceAnalysis + keepRules + replaceIntent.
  // No second LLM round-trip and no frame extraction is required.
  const plotParse = await parseReferenceVideoPlot(
    {
      videoUrl: referenceVideoUrl,
      window: {
        startMs: referenceWindow.startMs,
        durationMs: referenceWindow.durationMs,
      },
      story: input.story,
      replaceIntent: input.replaceIntent ?? input.story,
      aspectRatio: input.aspectRatio,
      promptOptions: input.promptOptions,
    },
    { invoke: dependencies.invokePlotParse },
  )

  // 裁剪各片段（视频编辑模型需要参考源视频片段）
  const clipInputs = plotParse.segments.map((segment) => ({
    sourceVideoUrl: referenceVideoUrl,
    startMs: segment.startMs,
    endMs: segment.endMs,
    durationSeconds: Math.max(1, Math.round((segment.endMs - segment.startMs) / 1000)),
    reason: segment.summary,
  }))
  const clippedSegments = await dependencies.clipSegments(referenceVideoUrl, clipInputs)

  const segmentsWithClips = plotParse.segments.map((segment, index) => ({
    sourceVideoUrl: referenceVideoUrl,
    startMs: segment.startMs,
    endMs: segment.endMs,
    durationSeconds: Math.max(1, Math.round((segment.endMs - segment.startMs) / 1000)),
    reason: segment.summary,
    clipUrl: clippedSegments[index]?.clipUrl,
  }))

  return normalizeResultFromPlotParse(input, plotParse, segmentsWithClips)
}

function normalizeResultFromPlotParse(
  input: ShortDramaPlanInput,
  plotParse: PlotParseResult,
  segments: Array<{ sourceVideoUrl: string; startMs: number; endMs: number; durationSeconds: number; reason?: string; clipUrl?: string }>,
): ShortDramaPlanDependencyResult {
  // referenceCast：优先用用户已确认的角色锚点，兜底用 omni 识别的角色
  let referenceCast: ShortDramaReferenceCharacter[]
  const userCast = input.referenceCast?.length ? input.referenceCast : undefined
  if (userCast) {
    referenceCast = userCast
  } else {
    referenceCast = plotParse.characters.map((c) => ({
      id: c.id,
      name: c.name,
      summary: c.summary,
      appearance: c.appearance,
      outfit: c.outfit,
      hairstyle: c.hairstyle,
      relation: c.relation,
    }))
  }

  // shotPlan：直接从 omni 输出的 segments 构建，renderPrompt 直连视频模型
  const shotPlan: ShortDramaCreateShotInput[] = plotParse.segments.map((segment, index) => ({
    stage: SEGMENT_STAGE_POOL[index] ?? `第 ${index + 1} 段`,
    summary: segment.summary,
    renderPrompt: segment.renderPrompt ?? buildDefaultRenderPrompt(segment, index),
    emotion: segment.emotion,
    sourceSummary: segment.sourceSummary ?? buildDefaultSourceSummary(segment, index),
    editInstruction: segment.editInstruction ?? buildDefaultEditInstruction(segment, index),
    lockedIdentityPolicy: DEFAULT_LOCKED_IDENTITY_POLICY,
    outfitChangePolicy: DEFAULT_OUTFIT_POLICY,
    hairstyleChangePolicy: DEFAULT_HAIRSTYLE_POLICY,
    referenceSegment: segments[index]
      ? {
          sourceVideoUrl: segments[index].sourceVideoUrl,
          startMs: segments[index].startMs,
          endMs: segments[index].endMs,
          clipUrl: segments[index].clipUrl,
          reason: segments[index].reason,
        }
      : undefined,
    characterIds: segment.characterIds,
  }))

  // referenceAnalysis：从 omni 输出直接构建
  const segmentBriefs: ShortDramaReferenceSegmentBrief[] = plotParse.segments.map((segment, index) => ({
    segmentIndex: index,
    summary: segment.summary,
    action: segment.action,
    emotion: segment.emotion,
    camera: segment.camera,
    endingBeat: segment.endingBeat,
    characterIds: segment.characterIds,
    editableSubject: segment.editableSubject,
    editableScene: segment.editableScene,
    editableAction: segment.editableAction,
    keepElements: segment.keepElements,
    editGoal: segment.editGoal,
  }))

  const referenceAnalysis: ShortDramaReferenceAnalysis = {
    originalVideoSummary: plotParse.overallSummary,
    relationshipSummary: plotParse.relationshipSummary,
    rhythmSummary: plotParse.rhythmSummary,
    endingBeat: plotParse.endingBeat,
    segmentBriefs,
  }

  // keepRules / replaceIntent：omni 输出优先，兜底用输入参数
  const keepRules = plotParse.keepRules?.length
    ? plotParse.keepRules
    : input.keepRules?.length
      ? input.keepRules
      : ['保持同一人物身份与脸部特征不变', '保持原片镜头节奏和停顿感']

  const replaceIntent = plotParse.replaceIntent?.trim()
    || input.replaceIntent?.trim()
    || input.story.trim()
    || '按用户要求改写主体和动作'

  const title = `参考视频改编 - ${input.story.slice(0, 30)}`
  const characters = referenceCast.map((c) => c.name)

  // 完整性校验
  assertPlanIntegrity(shotPlan, referenceCast, referenceAnalysis, keepRules, replaceIntent)

  return {
    title,
    summary: plotParse.overallSummary,
    characters,
    scene: '沿用参考视频原有场景',
    beats: shotPlan.map((shot) => shot.summary),
    tone: '电影感，镜头节奏沿用原片',
    finalPrompt: '保持人物身份一致，沿用原片镜头节奏与停顿感',
    shotDuration: shotPlan[0]?.referenceSegment
      ? Math.max(1, Math.round((shotPlan[0].referenceSegment.endMs - shotPlan[0].referenceSegment.startMs) / 1000))
      : 5,
    targetDuration: segments.reduce((sum, segment) => sum + segment.durationSeconds, 0),
    shotPlan,
    referenceCast,
    referenceAnalysis,
    keepRules,
    replaceIntent,
  }
}

// ---- 兜底生成 ----

function buildDefaultRenderPrompt(segment: PlotParseResult['segments'][number], index: number): string {
  return [
    `保留第 ${index + 1} 段原片镜头结构。`,
    segment.summary ? `原片内容：${segment.summary}。` : '',
    segment.action ? `动作：${segment.action}。` : '',
    segment.emotion ? `情绪：${segment.emotion}。` : '',
    segment.camera ? `运镜：${segment.camera}。` : '',
    segment.endingBeat ? `结尾停顿：${segment.endingBeat}。` : '',
    `按用户要求改写主体和动作，保持原片镜头节奏与停顿感。`,
  ].filter(Boolean).join(' ')
}

function buildDefaultSourceSummary(_segment: PlotParseResult['segments'][number], index: number): string {
  return `保留第 ${index + 1} 段原片镜头的主体动作与节奏`
}

function buildDefaultEditInstruction(_segment: PlotParseResult['segments'][number], index: number): string {
  return `保持第 ${index + 1} 段原片镜头结构不变，按用户要求改写主体和动作`
}

// ---- 完整性校验 ----

function assertPlanIntegrity(
  shotPlan: ShortDramaCreateShotInput[],
  referenceCast: ShortDramaReferenceCharacter[],
  referenceAnalysis: ShortDramaReferenceAnalysis,
  keepRules: string[],
  replaceIntent: string,
): void {
  if (referenceCast.length === 0) {
    throw new Error('参考视频改编规划缺少稳定角色锚点，请缩小窗口或补充说明后重试')
  }

  if (!referenceAnalysis.originalVideoSummary?.trim()) {
    throw new Error('参考视频改编规划缺少原片整体理解，请缩小窗口或补充说明后重试')
  }

  if (!referenceAnalysis.relationshipSummary?.trim()) {
    throw new Error('参考视频改编规划缺少角色关系总结，请缩小窗口或补充说明后重试')
  }

  if (!referenceAnalysis.rhythmSummary?.trim()) {
    throw new Error('参考视频改编规划缺少节奏总结，请缩小窗口或补充说明后重试')
  }

  if (!referenceAnalysis.endingBeat?.trim()) {
    throw new Error('参考视频改编规划缺少结尾停顿总结，请缩小窗口或补充说明后重试')
  }

  if (!referenceAnalysis.segmentBriefs?.length || referenceAnalysis.segmentBriefs.length !== shotPlan.length) {
    throw new Error('参考视频改编规划缺少逐段结构化分析，请缩小窗口或补充说明后重试')
  }

  if (keepRules.length === 0) {
    throw new Error('参考视频改编规划缺少保留规则，请缩小窗口或补充说明后重试')
  }

  if (!replaceIntent.trim()) {
    throw new Error('参考视频改编规划缺少替换目标，请补充说明后重试')
  }

  shotPlan.forEach((shot, index) => {
    if (!shot.sourceSummary?.trim()) {
      throw new Error(`参考视频改编规划第 ${index + 1} 段缺少原片保留摘要`)
    }

    if (!shot.editInstruction?.trim()) {
      throw new Error(`参考视频改编规划第 ${index + 1} 段缺少改写指令`)
    }

    if (!shot.renderPrompt?.trim()) {
      throw new Error(`参考视频改编规划第 ${index + 1} 段缺少渲染提示词`)
    }

    if ((shot.characterIds?.length ?? 0) === 0) {
      throw new Error(`参考视频改编规划第 ${index + 1} 段缺少角色映射`)
    }
  })
}