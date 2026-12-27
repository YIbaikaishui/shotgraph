/**
 * create-graph state machine: plan validation, shot preparation, model selection, materialization,
 * persistence, start, and the critical cleanupDraft branch when startWorkflow fails.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ShortDramaCreateInput, ShortDramaPlanResult } from '../src/index'
import {
  buildOriginalCreateInput,
  captureRejection,
  createTestEnv,
  errorCode,
  TEST_STORY,
  TEST_USER,
} from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
})

async function planOriginal(env: ReturnType<typeof createTestEnv>, targetDuration: 30 | 60 = 60): Promise<ShortDramaPlanResult> {
  return env.runner.plan({ userId: TEST_USER, story: TEST_STORY, targetDuration, aspectRatio: '9:16' })
}

async function planReferenceVideo(env: ReturnType<typeof createTestEnv>): Promise<{
  createInput: ShortDramaCreateInput
}> {
  const referenceVideoUrl = 'mock://video/night?durationMs=16000&aspectRatio=9:16'
  const plan = await env.runner.plan({
    userId: TEST_USER,
    story: '改写参考视频',
    targetDuration: 60,
    aspectRatio: '9:16',
    referenceVideoUrl,
    selectedWindowStartMs: 0,
    selectedWindowDurationMs: 12_000,
    replaceIntent: '把原片主角替换为新角色',
  })
  return {
    createInput: {
      userId: TEST_USER,
      title: plan.title,
      story: '改写参考视频',
      summary: plan.summary,
      scene: plan.scene,
      tone: plan.tone,
      targetDuration: plan.targetDuration,
      shotDuration: plan.shotDuration,
      aspectRatio: '9:16',
      selectedModel: plan.selectedModel.value,
      beats: plan.beats,
      shotPlan: plan.shotPlan,
      characters: plan.characters,
      referenceCast: plan.referenceCast,
      referenceAnalysis: plan.referenceAnalysis,
      keepRules: plan.keepRules,
      replaceIntent: plan.replaceIntent,
      referenceVideoUrl,
      selectedWindowStartMs: 0,
      selectedWindowDurationMs: 12_000,
    },
  }
}

describe('create graph — original happy path', () => {
  it('plan → create → start：持久化完整节点图并返回启动摘要', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env)
    const started = await env.runner.createAndStart(buildOriginalCreateInput(plan))

    expect(started).toEqual({
      id: 'wf-0001',
      title: 'Shotgraph - 宿舍夜谈',
      status: 'running',
      runStatus: 'queued',
    })

    const stored = await env.store.get('wf-0001')
    expect(stored).toBeDefined()
    expect(stored?.status).toBe('running')
    expect(stored?.userId).toBe(TEST_USER)
    expect(stored?.startedAt).toBeTruthy()
    expect(stored?.summary).toEqual(started)

    const payload = stored!.payload
    expect(payload.title).toBe('Shotgraph - 宿舍夜谈')
    expect(payload.project.workflowMode).toBe('ai_short')
    expect(payload.project.aspectRatio).toBe('9:16')
    expect(payload.project.targetDuration).toBe(60)
    expect(payload.project.preferredVideoModel).toBe('mock-video-standard')
    expect(payload.characters.map((character) => character.name)).toEqual(['林小满', '陈学长', '老板娘'])
    expect(payload.shots).toHaveLength(6)
    expect(payload.shots[0]?.linkedNodeIds).toEqual(['video-shot-1'])
    expect(payload.shots[0]?.duration).toBe(10)
    expect(payload.shots.map((shot) => shot.preferredVideoModel)).toEqual([
      'mock-video-standard',
      'mock-video-standard',
      'mock-video-standard',
      'mock-video-standard',
      'mock-video-standard',
      'mock-video-pro',
    ])

    const nodeIds = payload.nodes.map((node) => node.id)
    expect(nodeIds).toEqual([
      'charcard-1',
      'charcard-2',
      'charcard-3',
      'ai-short-primary-image',
      'video-shot-1',
      'video-shot-2',
      'video-shot-3',
      'video-shot-4',
      'video-shot-5',
      'video-shot-6',
      'compose-final',
    ])

    const shot1 = payload.nodes.find((node) => node.id === 'video-shot-1')!
    expect(shot1.config.mode).toBe('image-reference')
    expect(shot1.config.image_url).toBe('{{ai-short-primary-image.output_url}}')
    expect(shot1.config.image_urls).toEqual(['{{charcard-1.output_url}}'])
    expect(shot1.config.prompt).toContain('@图片1林小满')
    expect(shot1.config.model).toBe('mock-video-standard')

    // Shot 4 features 林小满 + 陈学长 in that order → tokens align with injected cards.
    const shot4 = payload.nodes.find((node) => node.id === 'video-shot-4')!
    expect(shot4.config.image_urls).toEqual(['{{charcard-1.output_url}}', '{{charcard-2.output_url}}'])
    expect(shot4.config.prompt).toContain('@图片1林小满')
    expect(shot4.config.prompt).toContain('@图片2陈学长')

    // Shot 6 is the hero shot (uses the upgraded model) and casts 林小满 + 老板娘.
    const shot6 = payload.nodes.find((node) => node.id === 'video-shot-6')!
    expect(shot6.config.model).toBe('mock-video-pro')
    expect(shot6.config.image_urls).toEqual(['{{charcard-1.output_url}}', '{{charcard-3.output_url}}'])
    expect(shot6.config.prompt).toContain('@图片1林小满')
    expect(shot6.config.prompt).toContain('@图片2老板娘')

    const compose = payload.nodes.find((node) => node.id === 'compose-final')!
    expect(compose.config.compose_mode).toBe('concat')
    expect(compose.config.inputNodeIds).toEqual([
      'video-shot-1',
      'video-shot-2',
      'video-shot-3',
      'video-shot-4',
      'video-shot-5',
      'video-shot-6',
    ])
    expect(payload.edges.filter((edge) => edge.targetNodeId === 'compose-final')).toHaveLength(6)
    expect(payload.edges.some((edge) => edge.sourceNodeId === 'charcard-2' && edge.targetNodeId === 'video-shot-2')).toBe(true)
    expect(payload.edges.some((edge) => edge.sourceNodeId === 'charcard-1' && edge.targetNodeId === 'video-shot-3')).toBe(false)
  })

  it('没有 referenceCast 时用 characters 兜底生成角色卡', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env)
    const input = buildOriginalCreateInput(plan, { referenceCast: undefined })
    const started = await env.runner.createAndStart(input)
    const stored = await env.store.get(started.id)

    expect(stored?.payload.characters.map((character) => character.id)).toEqual([
      'story-character-1',
      'story-character-2',
      'story-character-3',
    ])
    expect(stored?.payload.nodes.filter((node) => node.id.startsWith('charcard-'))).toHaveLength(3)
  })

  it('成功启动时不会触发 cleanupDraft', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env)
    const deleteSpy = vi.spyOn(env.store, 'delete')

    const started = await env.runner.createAndStart(buildOriginalCreateInput(plan))

    expect(started.id).toBe('wf-0001')
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(await env.store.get('wf-0001')).toBeDefined()
  })
})

describe('create graph — cleanupDraft on start failure', () => {
  it('startWorkflow 失败时自动删除已创建的草稿并抛出原始错误', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env)
    const deleteSpy = vi.spyOn(env.store, 'delete')
    vi.spyOn(env.store, 'start').mockRejectedValueOnce(new Error('start exploded'))

    const error = await captureRejection(env.runner.createAndStart(buildOriginalCreateInput(plan)))

    expect((error as Error).message).toBe('start exploded')
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(deleteSpy).toHaveBeenCalledWith('wf-0001', TEST_USER)
    expect(await env.store.get('wf-0001')).toBeUndefined()
    expect(await env.store.list()).toEqual([])
  })

  it('cleanup 删除也失败时仍以 start 的原始错误为准', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env)
    const deleteSpy = vi.spyOn(env.store, 'delete').mockRejectedValueOnce(new Error('delete exploded'))
    vi.spyOn(env.store, 'start').mockRejectedValueOnce(new Error('start exploded'))

    const error = await captureRejection(env.runner.createAndStart(buildOriginalCreateInput(plan)))

    expect((error as Error).message).toBe('start exploded')
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(deleteSpy).toHaveBeenCalledWith('wf-0001', TEST_USER)
  })

  it('start 返回 rejected 非 Error 值时被规范化为 Error 并清理草稿', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env, 30)
    const deleteSpy = vi.spyOn(env.store, 'delete')
    vi.spyOn(env.store, 'start').mockRejectedValueOnce('plain string failure')

    const error = await captureRejection(env.runner.createAndStart(buildOriginalCreateInput(plan)))

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('plain string failure')
    expect(deleteSpy).toHaveBeenCalledWith('wf-0001', TEST_USER)
    expect(await env.store.get('wf-0001')).toBeUndefined()
  })
})

describe('create graph — validatePlan', () => {
  it('镜头数与目标时长不一致时以 INVALID_SHOT_COUNT 拒绝，且不创建草稿', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env, 60)
    const createSpy = vi.spyOn(env.store, 'create')

    const error = await captureRejection(env.runner.createAndStart(buildOriginalCreateInput(plan, {
      shotPlan: plan.shotPlan.slice(0, 4),
      beats: plan.beats.slice(0, 4),
    })))

    expect(errorCode(error)).toBe('INVALID_SHOT_COUNT')
    expect(createSpy).not.toHaveBeenCalled()
    expect(await env.store.list()).toEqual([])
  })

  it('阶段数与镜头数不一致时以 INVALID_BEAT_COUNT 拒绝', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env, 60)

    const error = await captureRejection(env.runner.createAndStart(buildOriginalCreateInput(plan, {
      beats: plan.beats.slice(0, 5),
    })))

    expect(errorCode(error)).toBe('INVALID_BEAT_COUNT')
    expect(await env.store.list()).toEqual([])
  })

  it('单段时长不符合 60/6 规则时以 INVALID_SHOT_DURATION 拒绝', async () => {
    const env = createTestEnv()
    const plan = await planOriginal(env, 60)

    const error = await captureRejection(env.runner.createAndStart(buildOriginalCreateInput(plan, {
      shotDuration: 15,
    })))

    expect(errorCode(error)).toBe('INVALID_SHOT_DURATION')
    expect(await env.store.list()).toEqual([])
  })
})

describe('create graph — reference video branch', () => {
  it('已带 clipUrl 的分段不会重复裁剪，物化为 video-edit 节点图', async () => {
    const env = createTestEnv()
    const { createInput } = await planReferenceVideo(env)
    const clipSpy = vi.spyOn(env.media, 'clipSegments')
    const deleteSpy = vi.spyOn(env.store, 'delete')

    const started = await env.runner.createAndStart(createInput)

    expect(clipSpy).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
    const stored = await env.store.get(started.id)
    const payload = stored!.payload
    expect(payload.project.workflowMode).toBe('ai_short')
    expect(payload.project.referenceVideoUrl).toBe('mock://video/night?durationMs=16000&aspectRatio=9:16')
    expect(payload.project.targetDuration).toBe(12)
    expect(payload.nodes.filter((node) => node.type === 'video')).toHaveLength(4)
    expect(payload.nodes.some((node) => node.type === 'compose')).toBe(true)

    const videoNodes = payload.nodes.filter((node) => node.type === 'video')
    for (const node of videoNodes) {
      expect(node.config.mode).toBe('video-edit')
      expect(node.config.aspect_ratio).toBe('9:16')
      expect(node.config.duration).toBe(3)
      expect(node.config.sourceVideoUrl).toMatch(/^mock:\/\/clips\//)
      expect(node.config.image_url).toBeUndefined()
      expect(node.config.prompt).toContain('这是参考视频分段编辑镜头')
      expect(node.config.prompt).toContain('保留规则')
      expect(node.config.prompt).toContain('必须保持同一人物身份与脸部特征不变')
    }
    expect(payload.characters.map((character) => character.name)).toEqual(['林小满', '陈学长'])
    expect(payload.shots.map((shot) => shot.characterIds)).toEqual([
      ['character-1'],
      ['character-1', 'character-2'],
      ['character-2'],
      ['character-1'],
    ])
  })

  it('分段缺少 clipUrl 时在创建阶段调用 clipSegments 补齐', async () => {
    const env = createTestEnv()
    const { createInput } = await planReferenceVideo(env)
    const strippedShotPlan = createInput.shotPlan.map((shot) => ({
      ...shot,
      referenceSegment: shot.referenceSegment
        ? {
            sourceVideoUrl: shot.referenceSegment.sourceVideoUrl,
            startMs: shot.referenceSegment.startMs,
            endMs: shot.referenceSegment.endMs,
            reason: shot.referenceSegment.reason,
          }
        : undefined,
    }))
    const clipSpy = vi.spyOn(env.media, 'clipSegments')

    const started = await env.runner.createAndStart({ ...createInput, shotPlan: strippedShotPlan })

    expect(clipSpy).toHaveBeenCalledTimes(1)
    expect(clipSpy.mock.calls[0]?.[0]).toBe('mock://video/night?durationMs=16000&aspectRatio=9:16')
    expect(clipSpy.mock.calls[0]?.[1]).toHaveLength(4)
    const stored = await env.store.get(started.id)
    const videoNodes = stored!.payload.nodes.filter((node) => node.type === 'video')
    expect(videoNodes.every((node) => node.config.sourceVideoUrl?.startsWith('mock://clips/'))).toBe(true)
    expect(stored!.payload.shots.map((shot) => shot.duration)).toEqual([3, 3, 3, 3])
  })

  it('参考分段缺少 editInstruction 时以 REFERENCE_EDIT_INSTRUCTION_REQUIRED 拒绝', async () => {
    const env = createTestEnv()
    const { createInput } = await planReferenceVideo(env)
    const shotPlan = createInput.shotPlan.map((shot, index) => (
      index === 1 ? { ...shot, editInstruction: '   ' } : shot
    ))

    const error = await captureRejection(env.runner.createAndStart({ ...createInput, shotPlan }))

    expect(errorCode(error)).toBe('REFERENCE_EDIT_INSTRUCTION_REQUIRED')
    expect(await env.store.list()).toEqual([])
  })

  it('参考分段缺失时以 REFERENCE_SEGMENT_REQUIRED 拒绝', async () => {
    const env = createTestEnv()
    const { createInput } = await planReferenceVideo(env)
    const shotPlan = createInput.shotPlan.map((shot, index) => (
      index === 0 ? { ...shot, referenceSegment: undefined } : shot
    ))

    const error = await captureRejection(env.runner.createAndStart({ ...createInput, shotPlan }))

    expect(errorCode(error)).toBe('REFERENCE_SEGMENT_REQUIRED')
    expect(await env.store.list()).toEqual([])
  })
})

describe('create graph — video-inspired branch', () => {
  it('物化 image → video（+ audio）→ compose 节点图并注入角色肖像', async () => {
    const env = createTestEnv()
    const plan = await env.runner.plan({
      userId: TEST_USER,
      story: '用原片角色拍一个新故事',
      targetDuration: 60,
      aspectRatio: '9:16',
      referenceVideoUrl: 'mock://video/inspired?durationMs=20000&aspectRatio=9:16',
      creationIntent: 'new_story_with_characters',
      selectedImageModel: 'mock-image-v1',
    })
    const started = await env.runner.createAndStart({
      userId: TEST_USER,
      title: plan.title,
      story: '用原片角色拍一个新故事',
      summary: plan.summary,
      scene: plan.scene,
      tone: plan.tone,
      targetDuration: plan.targetDuration,
      shotDuration: plan.shotDuration,
      aspectRatio: '9:16',
      selectedModel: plan.selectedModel.value,
      selectedImageModel: 'mock-image-v1',
      beats: plan.beats,
      shotPlan: plan.shotPlan,
      characters: plan.characters,
      referenceCast: plan.referenceCast,
      creationIntent: 'new_story_with_characters',
    })

    const stored = await env.store.get(started.id)
    const payload = stored!.payload
    expect(payload.project.workflowMode).toBe('ai_short_video_inspired')
    expect(payload.project.preferredImageModel).toBe('mock-image-v1')
    expect(payload.project.referenceVideoUrl).toBeUndefined()
    expect(payload.project.targetDuration).toBe(20)
    expect(payload.nodes.map((node) => `${node.id}:${node.type}`)).toEqual([
      'image-shot-1:image',
      'video-shot-1:video',
      'image-shot-2:image',
      'video-shot-2:video',
      'image-shot-3:image',
      'video-shot-3:video',
      'audio-shot-3:audio',
      'image-shot-4:image',
      'video-shot-4:video',
      'compose-final:compose',
    ])

    const image1 = payload.nodes.find((node) => node.id === 'image-shot-1')!
    expect(image1.config.model).toBe('mock-image-v1')
    expect(image1.config.image_urls?.length).toBe(2)
    expect(image1.config.image_urls?.every((url) => url.startsWith('data:image/svg+xml'))).toBe(true)

    const video1 = payload.nodes.find((node) => node.id === 'video-shot-1')!
    expect(video1.config.mode).toBe('image-to-video')
    expect(video1.config.image_url).toBe('{{image-shot-1.output_url}}')
    expect(video1.config.image_urls?.length).toBe(2)
    expect(video1.config.sourceVideoUrl).toBeUndefined()
    expect(video1.config.duration).toBe(5)

    const video3 = payload.nodes.find((node) => node.id === 'video-shot-3')!
    expect(video3.config.duration).toBe(6)
    expect(video3.config.audio_url).toBe('{{audio-shot-3.audio_url}}')

    const audio3 = payload.nodes.find((node) => node.id === 'audio-shot-3')!
    expect(audio3.config.text_to_speech).toBe(true)
    expect(audio3.config.script).toBe('这一次，换我先开口。')

    expect(payload.edges.some((edge) => edge.sourceNodeId === 'image-shot-2' && edge.targetNodeId === 'video-shot-2')).toBe(true)
    expect(payload.edges.some((edge) => edge.sourceNodeId === 'audio-shot-3' && edge.targetNodeId === 'video-shot-3')).toBe(true)
    expect(payload.nodes.find((node) => node.id === 'compose-final')?.config.inputNodeIds).toEqual([
      'video-shot-1',
      'video-shot-2',
      'video-shot-3',
      'video-shot-4',
    ])
    expect(payload.shots.map((shot) => shot.characterIds)).toEqual([
      ['character-1', 'character-2'],
      ['character-1', 'character-2'],
      ['character-1', 'character-2'],
      ['character-1', 'character-2'],
    ])
  })
})
