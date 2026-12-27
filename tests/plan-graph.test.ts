/**
 * plan-graph state machine: routing between the three planning modes (original / reference_video /
 * video_inspired), model-selection hand-off, and graceful fallback for original plans.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PlotParserError } from '../src/reference-video'
import type { LlmMessage } from '../src/shared/base-types'
import { captureRejection, createTestEnv, errorCode, TEST_USER } from './helpers'

const REFERENCE_URL = 'mock://video/night?durationMs=16000&aspectRatio=9:16'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('plan graph — original mode', () => {
  it('无参考视频时走原创规划：6 段 × 10 秒，并附带选模结果', async () => {
    const env = createTestEnv()
    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '宿舍夜谈',
      targetDuration: 60,
      aspectRatio: '9:16',
    })

    expect(env.llm.calls).toHaveLength(1)
    expect(plan.title).toBe('宿舍夜谈')
    expect(plan.characters).toEqual(['林小满', '陈学长', '老板娘'])
    expect(plan.shotPlan).toHaveLength(6)
    expect(plan.shotDuration).toBe(10)
    expect(plan.targetDuration).toBe(60)
    expect(plan.shotPlan[0]?.characterIds).toEqual(['story-character-1'])
    expect(plan.referenceCast?.map((character) => character.id)).toEqual([
      'story-character-1',
      'story-character-2',
      'story-character-3',
    ])

    // Model-selection node ran after planning and its result was merged into the plan.
    expect(plan.selectedModel.value).toBe('mock-video-standard')
    expect(plan.shotModelPlan).toHaveLength(6)
    expect(plan.shotModelPlan.map((shot) => shot.strategy)).toEqual([
      'default',
      'transition',
      'transition',
      'transition',
      'transition',
      'hero',
    ])
    expect(plan.shotModelPlan.at(-1)?.selectedModel.value).toBe('mock-video-pro')
    expect(plan.estimatedCost).toBe(84)
    expect(plan.perShotEstimatedCost).toBe(14)
    expect(plan.balance).toBe(1000)
    expect(plan.hasEnoughBalance).toBe(true)
    expect(plan.alternatives.map((option) => option.value)).toEqual(['mock-video-pro'])
  })

  it('30 秒目标推导为 4 段 × 8 秒', async () => {
    const env = createTestEnv()
    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '雨夜重逢',
      targetDuration: 30,
    })

    expect(plan.shotPlan).toHaveLength(4)
    expect(plan.shotDuration).toBe(8)
    expect(plan.targetDuration).toBe(30)
    expect(plan.shotPlan.every((shot) => shot.renderPrompt.includes('约 8 秒'))).toBe(true)
  })

  it('LLM 调用抛错时降级为确定性 fallback 方案，仍完成选模', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const env = createTestEnv({
      llm: { respond: () => { throw new Error('llm offline') } },
    })

    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '主角在雨夜的天台等人',
      targetDuration: 60,
      aspectRatio: '9:16',
    })

    expect(warn).toHaveBeenCalled()
    expect(plan.shotPlan).toHaveLength(6)
    expect(plan.shotDuration).toBe(10)
    expect(plan.characters).toEqual(['主角'])
    expect(plan.title).toBe('主角短剧')
    expect(plan.shotPlan[0]?.renderPrompt).toContain('围绕')
    expect(plan.selectedModel.value).toBe('mock-video-standard')
    expect(plan.estimatedCost).toBeGreaterThan(0)
  })

  it('LLM 返回非法 JSON 时 parsePlanResponse 逐字段降级而不抛错', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const env = createTestEnv({
      llm: { respond: () => 'sorry, I cannot produce JSON today' },
    })

    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '主角在雨夜的天台等人',
      targetDuration: 30,
    })

    expect(plan.shotPlan).toHaveLength(4)
    expect(plan.shotDuration).toBe(8)
    expect(plan.shotPlan[0]?.stage).toBe('开场建立')
    expect(plan.characters).toEqual(['主角'])
    expect(plan.finalPrompt).toContain('30秒')
    expect(plan.selectedModel.value).toBe('mock-video-standard')
  })

  it('没有参考视频时 creationIntent=new_story_with_characters 仍走原创规划', async () => {
    const env = createTestEnv()
    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '雨夜重逢',
      targetDuration: 30,
      creationIntent: 'new_story_with_characters',
    })

    expect(env.llm.calls).toHaveLength(1)
    expect(plan.shotPlan).toHaveLength(4)
    expect(plan.shotDuration).toBe(8)
    expect(plan.referenceCast?.[0]?.portraitUrls).toBeUndefined()
  })
})

describe('plan graph — reference_video mode', () => {
  it('有参考视频且非新故事意图：探测 → 剧情解析 → 裁剪片段 → 选模', async () => {
    const env = createTestEnv()
    const probeSpy = vi.spyOn(env.media, 'probeSourceVideo')
    const clipSpy = vi.spyOn(env.media, 'clipSegments')
    const selectSpy = vi.spyOn(env.modelSelection, 'planStoryboardVideo')

    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '保留夜景节奏，把主角换成新的角色。',
      targetDuration: 60,
      aspectRatio: '9:16',
      referenceVideoUrl: REFERENCE_URL,
      selectedWindowStartMs: 0,
      selectedWindowDurationMs: 12_000,
      replaceIntent: '把原片主角替换为新角色',
    })

    // A single multimodal plot-parse call, routed through invokePlotParse.
    expect(env.llm.calls).toHaveLength(1)
    const plotMessages: LlmMessage[] = env.llm.calls[0]!
    const userParts = plotMessages[1]?.content
    expect(Array.isArray(userParts)).toBe(true)
    expect(Array.isArray(userParts) && userParts.some((part) => part.type === 'video_url')).toBe(true)
    const textPart = Array.isArray(userParts)
      ? userParts.find((part) => part.type === 'text')
      : undefined
    expect(textPart && textPart.type === 'text' ? textPart.text : '').toContain('0ms 到 12000ms')

    expect(probeSpy).toHaveBeenCalledWith(REFERENCE_URL)
    expect(clipSpy).toHaveBeenCalledTimes(1)
    expect(clipSpy.mock.calls[0]?.[1]).toHaveLength(4)

    expect(plan.shotPlan).toHaveLength(4)
    expect(plan.shotDuration).toBe(3)
    expect(plan.targetDuration).toBe(12)
    expect(plan.shotPlan.map((shot) => Math.round(((shot.referenceSegment?.endMs ?? 0) - (shot.referenceSegment?.startMs ?? 0)) / 1000))).toEqual([3, 3, 3, 3])
    expect(plan.shotPlan.map((shot) => `${shot.referenceSegment?.startMs}-${shot.referenceSegment?.endMs}`)).toEqual([
      '0-3000',
      '3000-6000',
      '6000-9000',
      '9000-12000',
    ])
    expect(plan.shotPlan.every((shot) => shot.referenceSegment?.clipUrl?.startsWith('mock://clips/'))).toBe(true)
    expect(plan.shotPlan.every((shot) => (shot.editInstruction ?? '').length > 0)).toBe(true)
    expect(plan.referenceCast?.map((character) => character.id)).toEqual(['character-1', 'character-2'])
    expect(plan.referenceAnalysis?.segmentBriefs).toHaveLength(4)
    expect(plan.referenceAnalysis?.originalVideoSummary).toBeTruthy()
    expect(plan.referenceAnalysis?.relationshipSummary).toBeTruthy()
    expect(plan.referenceAnalysis?.rhythmSummary).toBeTruthy()
    expect(plan.referenceAnalysis?.endingBeat).toBeTruthy()
    expect(plan.keepRules).toHaveLength(2)
    expect(plan.replaceIntent).toBe('把原片主角替换为新角色')

    // Model selection saw a VIDEO_TO_VIDEO request anchored on the source video.
    const selectionInput = selectSpy.mock.calls[0]?.[0]
    expect(selectionInput?.forceTaskType).toBe('VIDEO_TO_VIDEO')
    expect(selectionInput?.hasPrimaryImage).toBe(false)
    expect(selectionInput?.sourceVideoUrl).toBe(REFERENCE_URL)
    expect(selectionInput?.duration).toBe(3)
    expect(selectionInput?.shots).toHaveLength(4)
    expect(plan.selectedModel.value).toBe('mock-video-standard')
  })

  it('剧情解析结果不合法时抛出 PlotParserError（PLOT_PARSE_FAILED），不进入选模', async () => {
    const env = createTestEnv({
      llm: { respond: () => JSON.stringify({ overallSummary: 'only a summary' }) },
    })
    const spy = vi.spyOn(env.modelSelection, 'planStoryboardVideo')

    const error = await captureRejection(env.runner.plan({
      userId: TEST_USER,
      story: '改写',
      targetDuration: 60,
      referenceVideoUrl: REFERENCE_URL,
      selectedWindowStartMs: 0,
      selectedWindowDurationMs: 12_000,
    }))

    expect(error).toBeInstanceOf(PlotParserError)
    expect(errorCode(error)).toBe('PLOT_PARSE_FAILED')
    expect(spy).not.toHaveBeenCalled()
    expect(await env.store.list()).toHaveLength(0)
  })

  it('窗口超出源视频时长时以 REFERENCE_WINDOW_OUT_OF_RANGE 拒绝', async () => {
    const env = createTestEnv()
    const error = await captureRejection(env.runner.plan({
      userId: TEST_USER,
      story: '改写',
      targetDuration: 60,
      referenceVideoUrl: 'mock://video/short?durationMs=5000',
      selectedWindowStartMs: 0,
      selectedWindowDurationMs: 12_000,
    }))

    expect(errorCode(error)).toBe('REFERENCE_WINDOW_OUT_OF_RANGE')
    expect(env.llm.calls).toHaveLength(0)
  })
})

describe('plan graph — video_inspired mode', () => {
  it('抽帧 → 角色抽取 → 肖像抽帧 → 新故事规划', async () => {
    const env = createTestEnv()
    const framesSpy = vi.spyOn(env.media, 'extractDenseFrames')
    const portraitSpy = vi.spyOn(env.media, 'extractFrameAtTimestamps')

    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '用原片角色拍一个全新的夜晚重逢故事。',
      targetDuration: 60,
      aspectRatio: '9:16',
      referenceVideoUrl: 'mock://video/inspired?durationMs=20000&aspectRatio=9:16',
      creationIntent: 'new_story_with_characters',
      selectedImageModel: 'mock-image-v1',
    })

    expect(framesSpy).toHaveBeenCalledWith('mock://video/inspired?durationMs=20000&aspectRatio=9:16', 15)
    expect(portraitSpy).toHaveBeenCalledTimes(2)
    for (const call of portraitSpy.mock.calls) {
      expect(call[1].length).toBeGreaterThanOrEqual(1)
      expect(call[1].length).toBeLessThanOrEqual(2)
    }
    expect(env.llm.calls).toHaveLength(2)

    expect(plan.shotPlan).toHaveLength(4)
    expect(plan.shotPlan.map((shot) => shot.durationSeconds)).toEqual([5, 5, 6, 4])
    expect(plan.shotDuration).toBe(5)
    expect(plan.targetDuration).toBe(20)
    expect(plan.characters).toEqual(['林小满', '陈学长'])
    expect(plan.referenceCast).toHaveLength(2)
    expect(plan.referenceCast?.every((character) => (character.portraitUrls?.length ?? 0) === 2)).toBe(true)
    expect(plan.referenceCast?.[0]?.portraitUrls?.[0]).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    expect(plan.shotPlan[2]?.dialogue).toBe('这一次，换我先开口。')
    expect(plan.shotPlan.every((shot) => (shot.characterIds?.length ?? 0) === 2)).toBe(true)
    expect(plan.selectedModel.value).toBe('mock-video-standard')
  })

  it('参考视频 + new_story_with_characters 路由到 video_inspired 而非 reference_video', async () => {
    const env = createTestEnv()
    const clipSpy = vi.spyOn(env.media, 'clipSegments')
    const probeSpy = vi.spyOn(env.modelSelection, 'planStoryboardVideo')

    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '新故事',
      targetDuration: 30,
      referenceVideoUrl: 'mock://video/inspired?durationMs=20000',
      creationIntent: 'new_story_with_characters',
    })

    expect(clipSpy).not.toHaveBeenCalled()
    expect(plan.shotPlan.map((shot) => shot.durationSeconds)).toEqual([5, 5, 6, 4])
    expect(plan.referenceCast?.[0]?.portraitUrls?.length).toBe(2)
    expect(probeSpy).toHaveBeenCalledTimes(1)
    expect(probeSpy.mock.calls[0]?.[0].forceTaskType).toBe('IMAGE_TO_VIDEO')
    expect(probeSpy.mock.calls[0]?.[0].sourceVideoUrl).toBeUndefined()
  })
})
