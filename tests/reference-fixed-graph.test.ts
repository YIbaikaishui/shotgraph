/**
 * reference-fixed-graph state machine: model validation, probing, windowing, deterministic
 * segmentation, prompt planning (with fallback), clipping, persistence and failure cleanup.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildReferenceFixedSegments,
  resolveReferenceFixedWindow,
  type PrepareReferenceFixedInput,
} from '../src/reference-fixed'
import {
  buildReferenceFixedSegmentDurations,
  MAX_REFERENCE_FIXED_SEGMENT_SECONDS,
  MIN_REFERENCE_FIXED_SEGMENT_SECONDS,
} from '../src/reference-fixed/helpers'
import { captureRejection, createTestEnv, errorCode, TEST_USER } from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
})

const FIXED_URL = 'mock://video/fixed?durationMs=14000&aspectRatio=9:16'

function baseInput(overrides: Partial<PrepareReferenceFixedInput> = {}): PrepareReferenceFixedInput {
  return {
    userId: TEST_USER,
    story: '雨夜重逢的改编要求',
    referenceVideoUrl: FIXED_URL,
    selectedModel: 'mock-video-pro',
    preferredVideoResolution: '1080p',
    ...overrides,
  }
}

describe('reference-fixed graph — happy path', () => {
  it('探测 → 分段 → 提示词 → 裁剪 → 物化 → 持久化 → 启动', async () => {
    const env = createTestEnv()
    const started = await env.runner.createReferenceFixedAndStart(baseInput())

    expect(started).toEqual({
      id: 'wf-0001',
      title: 'Shotgraph - 雨夜重逢的改编要求',
      status: 'running',
      runStatus: 'queued',
    })

    const stored = await env.store.get(started.id)
    expect(stored?.status).toBe('running')
    const payload = stored!.payload
    expect(payload.characters).toEqual([])
    expect(payload.project.workflowMode).toBe('ai_short_reference_fixed')
    expect(payload.project.aspectRatio).toBe('9:16')
    expect(payload.project.targetDuration).toBe(14)
    expect(payload.project.preferredVideoModel).toBe('mock-video-pro')
    expect(payload.project.preferredVideoResolution).toBe('1080p')
    expect(payload.project.referenceVideoUrl).toBe(FIXED_URL)
    expect(payload.project.selectedWindowStartMs).toBe(0)
    expect(payload.project.selectedWindowDurationMs).toBe(14_000)

    expect(payload.shots.map((shot) => shot.duration)).toEqual([5, 5, 4])
    expect(payload.shots.map((shot) => `${shot.referenceSegment?.startMs}-${shot.referenceSegment?.endMs}`)).toEqual([
      '0-5000',
      '5000-10000',
      '10000-14000',
    ])
    expect(payload.shots.every((shot) => shot.referenceSegment?.clipUrl?.startsWith('mock://clips/'))).toBe(true)
    expect(payload.shots[0]?.promptDraft).toContain('雨夜重逢的改编要求')
    expect(payload.shots[0]?.promptDraft).toContain('第 1 段')

    expect(payload.nodes.map((node) => `${node.id}:${node.type}`)).toEqual([
      'video-shot-1:video',
      'video-shot-2:video',
      'video-shot-3:video',
      'compose-final:compose',
    ])
    const videoNodes = payload.nodes.filter((node) => node.type === 'video')
    expect(videoNodes.map((node) => node.config.duration)).toEqual([5, 5, 4])
    expect(videoNodes.every((node) => node.config.mode === 'video-edit')).toBe(true)
    expect(videoNodes.every((node) => node.config.aspect_ratio === '9:16')).toBe(true)
    expect(videoNodes.every((node) => node.config.model === 'mock-video-pro')).toBe(true)
    expect(videoNodes.every((node) => node.config.providerFallbackPolicy === 'strict')).toBe(true)
    expect(videoNodes.every((node) => node.config.sourceVideoUrl?.startsWith('mock://clips/'))).toBe(true)
    expect(videoNodes[0]?.config.prompt).toContain('雨夜重逢的改编要求')
    expect(payload.nodes.find((node) => node.id === 'compose-final')?.config.inputNodeIds).toEqual([
      'video-shot-1',
      'video-shot-2',
      'video-shot-3',
    ])
    expect(payload.edges.filter((edge) => edge.targetNodeId === 'compose-final').map((edge) => edge.sourceNodeId)).toEqual([
      'video-shot-1',
      'video-shot-2',
      'video-shot-3',
    ])
    expect(env.llm.calls).toHaveLength(1)
  })

  it('validateModel 节点收到 modelId 与分辨率', async () => {
    const env = createTestEnv()
    const validateSpy = vi.spyOn(env.modelSelection, 'validateReferenceFixedModel')

    await env.runner.createReferenceFixedAndStart(baseInput())

    expect(validateSpy).toHaveBeenCalledTimes(1)
    expect(validateSpy).toHaveBeenCalledWith({ modelId: 'mock-video-pro', preferredVideoResolution: '1080p' })
  })

  it('显式窗口被裁剪为 5 + 2 秒并保持绝对时间轴', async () => {
    const env = createTestEnv()
    const probeSpy = vi.spyOn(env.media, 'probeSourceVideo')
    const started = await env.runner.createReferenceFixedAndStart(baseInput({
      referenceVideoUrl: 'mock://video/long?durationMs=30000&aspectRatio=16:9',
      selectedWindowStartMs: 4000,
      selectedWindowDurationMs: 7000,
    }))

    expect(probeSpy).toHaveBeenCalledWith('mock://video/long?durationMs=30000&aspectRatio=16:9')
    const stored = await env.store.get(started.id)
    const payload = stored!.payload
    expect(payload.project.aspectRatio).toBe('16:9')
    expect(payload.project.selectedWindowStartMs).toBe(4000)
    expect(payload.project.selectedWindowDurationMs).toBe(7000)
    expect(payload.project.targetDuration).toBe(7)
    expect(payload.shots.map((shot) => shot.duration)).toEqual([5, 2])
    expect(payload.shots.map((shot) => `${shot.referenceSegment?.startMs}-${shot.referenceSegment?.endMs}`)).toEqual([
      '4000-9000',
      '9000-11000',
    ])
    expect(payload.nodes.filter((node) => node.type === 'video').every((node) => node.config.aspect_ratio === '16:9')).toBe(true)
  })

  it('英文 prompt 与自定义品牌贯穿提示词和标题', async () => {
    const env = createTestEnv()
    const started = await env.runner.createReferenceFixedAndStart(baseInput({
      promptOptions: { locale: 'en', brandName: 'Acme Studio' },
    }))

    expect(started.title).toBe('Acme Studio - 雨夜重逢的改编要求')
    const system = env.llm.calls[0]?.[0]?.content
    const user = env.llm.calls[0]?.[1]?.content
    expect(typeof system === 'string' ? system : '').toContain("You are Acme Studio's prompt planner for reference-fixed edits.")
    expect(typeof user === 'string' ? user : '').toContain('Segment count: 3')
    const stored = await env.store.get(started.id)
    const firstPrompt = stored!.payload.shots[0]?.promptDraft ?? ''
    expect(firstPrompt).toContain('Keep the camera movement, rhythm and pauses')
    expect(firstPrompt).toContain('segment 1')
  })
})

describe('reference-fixed graph — failures and cleanup', () => {
  it('窗口超出源视频时长时以 REFERENCE_WINDOW_OUT_OF_RANGE 拒绝，不调用 LLM', async () => {
    const env = createTestEnv()
    const error = await captureRejection(env.runner.createReferenceFixedAndStart(baseInput({
      referenceVideoUrl: 'mock://video/short?durationMs=5000',
      selectedWindowStartMs: 3000,
      selectedWindowDurationMs: 5000,
    })))

    expect(errorCode(error)).toBe('REFERENCE_WINDOW_OUT_OF_RANGE')
    expect(env.llm.calls).toHaveLength(0)
    expect(await env.store.list()).toEqual([])
  })

  it('模型 ID 为空时在探测前以 INVALID_MODEL 拒绝', async () => {
    const env = createTestEnv()
    const probeSpy = vi.spyOn(env.media, 'probeSourceVideo')
    const error = await captureRejection(env.runner.createReferenceFixedAndStart(baseInput({
      selectedModel: '   ',
    })))

    expect(errorCode(error)).toBe('INVALID_MODEL')
    expect(probeSpy).not.toHaveBeenCalled()
    expect(await env.store.list()).toEqual([])
  })

  it('分辨率不合法时在探测前以 INVALID_RESOLUTION 拒绝', async () => {
    const env = createTestEnv()
    const probeSpy = vi.spyOn(env.media, 'probeSourceVideo')
    const error = await captureRejection(env.runner.createReferenceFixedAndStart(baseInput({
      preferredVideoResolution: 'ultra',
    })))

    expect(errorCode(error)).toBe('INVALID_RESOLUTION')
    expect(probeSpy).not.toHaveBeenCalled()
    expect(await env.store.list()).toEqual([])
  })

  it('LLM 返回的提示词段数不符时回退到确定性模板提示词', async () => {
    const env = createTestEnv({
      llm: { respond: () => JSON.stringify({ prompts: ['only one prompt'] }) },
    })

    const started = await env.runner.createReferenceFixedAndStart(baseInput())
    const stored = await env.store.get(started.id)
    const prompts = stored!.payload.shots.map((shot) => shot.promptDraft)

    expect(prompts).toHaveLength(3)
    for (const [index, prompt] of prompts.entries()) {
      expect(prompt).toContain('保留原片对应时间段的镜头运动、节奏和停顿感')
      expect(prompt).toContain('雨夜重逢的改编要求')
      expect(prompt).toContain(`当前处理第 ${index + 1} 段`)
    }
  })

  it('clipSegments 失败时直接拒绝且不创建任何草稿', async () => {
    const env = createTestEnv()
    const createSpy = vi.spyOn(env.store, 'create')
    vi.spyOn(env.media, 'clipSegments').mockRejectedValueOnce(new Error('clip exploded'))

    const error = await captureRejection(env.runner.createReferenceFixedAndStart(baseInput()))

    expect((error as Error).message).toBe('clip exploded')
    expect(createSpy).not.toHaveBeenCalled()
    expect(await env.store.list()).toEqual([])
  })

  it('startWorkflow 失败时自动清理已创建的草稿', async () => {
    const env = createTestEnv()
    const deleteSpy = vi.spyOn(env.store, 'delete')
    vi.spyOn(env.store, 'start').mockRejectedValueOnce(new Error('start exploded'))

    const error = await captureRejection(env.runner.createReferenceFixedAndStart(baseInput()))

    expect((error as Error).message).toBe('start exploded')
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(deleteSpy).toHaveBeenCalledWith('wf-0001', TEST_USER)
    expect(await env.store.get('wf-0001')).toBeUndefined()
    expect(await env.store.list()).toEqual([])
  })
})

describe('reference-fixed segmentation helpers', () => {
  it('buildReferenceFixedSegmentDurations 覆盖所有合法切分与边界', () => {
    expect(MAX_REFERENCE_FIXED_SEGMENT_SECONDS).toBe(5)
    expect(MIN_REFERENCE_FIXED_SEGMENT_SECONDS).toBe(2)
    expect(buildReferenceFixedSegmentDurations(2)).toEqual([2])
    expect(buildReferenceFixedSegmentDurations(5)).toEqual([5])
    expect(buildReferenceFixedSegmentDurations(6)).toEqual([3, 3])
    expect(buildReferenceFixedSegmentDurations(7)).toEqual([5, 2])
    expect(buildReferenceFixedSegmentDurations(10)).toEqual([5, 5])
    expect(buildReferenceFixedSegmentDurations(11)).toEqual([5, 3, 3])
    expect(buildReferenceFixedSegmentDurations(12)).toEqual([5, 5, 2])
    expect(buildReferenceFixedSegmentDurations(13)).toEqual([5, 5, 3])
    expect(buildReferenceFixedSegmentDurations(20)).toEqual([5, 5, 5, 5])

    let caught: unknown
    try {
      buildReferenceFixedSegmentDurations(1)
    } catch (error) {
      caught = error
    }
    expect(errorCode(caught)).toBe('REFERENCE_WINDOW_TOO_SHORT')
  })

  it('buildReferenceFixedSegments 从窗口起点连续切分并精确覆盖窗口末尾', () => {
    const window = resolveReferenceFixedWindow(30_000, 2000, 11_000)
    expect(window).toEqual({ startMs: 2000, durationMs: 11_000 })

    const segments = buildReferenceFixedSegments(' mock://video/x ', window)
    expect(segments.map((segment) => segment.durationSeconds)).toEqual([5, 3, 3])
    expect(segments.map((segment) => `${segment.startMs}-${segment.endMs}`)).toEqual([
      '2000-7000',
      '7000-10000',
      '10000-13000',
    ])
    expect(segments.at(-1)?.endMs).toBe(window.startMs + window.durationMs)
    expect(segments.every((segment) => segment.sourceVideoUrl === 'mock://video/x')).toBe(true)
    expect(segments[1]?.reason).toContain('固定模板第 2 段')
  })

  it('resolveReferenceFixedWindow 缺省覆盖整条视频', () => {
    expect(resolveReferenceFixedWindow(12_000)).toEqual({ startMs: 0, durationMs: 12_000 })
  })
})
