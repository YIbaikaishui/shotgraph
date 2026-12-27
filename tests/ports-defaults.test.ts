/**
 * Zero-dependency default ports: InMemoryWorkflowStore, JsonFileExporter, MockMediaPort,
 * defaultModelSelector, MockLlmPort, createMockPorts, plus schema validation of real artifacts.
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  extractJsonObject,
  qaReportSchema,
  shortDramaPlanResultSchema,
  storedWorkflowSchema,
  verifyStoryboardWorkflow,
  workflowCreatePayloadSchema,
  type LlmMessage,
  type ShortDramaStoryboardModelSelectionInput,
  type WorkflowCreatePayload,
} from '../src/index'
import {
  DEFAULT_MODEL_CATALOG,
  InMemoryWorkflowStore,
  JsonFileExporter,
  MockLlmPort,
  MockMediaPort,
  createDefaultModelSelector,
  createJsonFileExporter,
  createMockPorts,
  defaultModelSelector,
} from '../src/testing'
import { buildOriginalFixture, captureRejection, errorCode, type OriginalFixture } from './helpers'

let fixture: OriginalFixture

beforeAll(async () => {
  fixture = await buildOriginalFixture()
})

function payloadClone(): WorkflowCreatePayload {
  return structuredClone(fixture.payload)
}

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shotgraph-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// InMemoryWorkflowStore
// ---------------------------------------------------------------------------

describe('InMemoryWorkflowStore', () => {
  it('create 生成递增 ID、draft 状态并深拷贝载荷', async () => {
    const store = new InMemoryWorkflowStore()
    const payload = payloadClone()
    const first = await store.create('user-1', payload)
    const second = await store.create('user-2', { ...payloadClone(), title: 'Second workflow' })

    expect(first).toEqual({ id: 'wf-0001', title: payload.title })
    expect(second).toEqual({ id: 'wf-0002', title: 'Second workflow' })

    payload.title = 'mutated after create'
    payload.nodes[0]!.config.prompt = 'mutated'
    const stored = await store.get('wf-0001')
    expect(stored?.status).toBe('draft')
    expect(stored?.userId).toBe('user-1')
    expect(stored?.title).toBe(fixture.payload.title)
    expect(stored?.payload.nodes[0]?.config.prompt).toBe(fixture.payload.nodes[0]?.config.prompt)
    expect(stored?.startedAt).toBeUndefined()
    expect(stored?.summary).toBeUndefined()

    // Mutating the returned copy must not leak back into the store.
    stored!.title = 'changed copy'
    expect((await store.get('wf-0001'))?.title).toBe(fixture.payload.title)
  })

  it('start 将工作流转为 running 并返回摘要；重复 start 被拒绝', async () => {
    let tick = 0
    const store = new InMemoryWorkflowStore({
      idPrefix: 'job',
      clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    })
    const created = await store.create('user-1', payloadClone())
    expect(created.id).toBe('job-0001')

    const summary = await store.start(created.id, 'user-1')
    expect(summary).toEqual({
      id: 'job-0001',
      title: fixture.payload.title,
      status: 'running',
      runStatus: 'queued',
    })

    const stored = await store.get(created.id)
    expect(stored?.status).toBe('running')
    expect(stored?.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect(stored?.startedAt).toBe('2026-01-01T00:00:01.000Z')
    expect(stored?.updatedAt).toBe('2026-01-01T00:00:01.000Z')
    expect(stored?.summary).toEqual(summary)

    const again = await captureRejection(store.start(created.id, 'user-1'))
    expect(errorCode(again)).toBe('WORKFLOW_ALREADY_RUNNING')
  })

  it('startedStatus / startedRunStatus 可配置', async () => {
    const store = new InMemoryWorkflowStore({ startedStatus: 'queued', startedRunStatus: 'pending' })
    const created = await store.create('user-1', payloadClone())
    const summary = await store.start(created.id, 'user-1')
    expect(summary.status).toBe('queued')
    expect(summary.runStatus).toBe('pending')
  })

  it('归属校验：不存在、他人工作流分别报 WORKFLOW_NOT_FOUND / WORKFLOW_FORBIDDEN', async () => {
    const store = new InMemoryWorkflowStore()
    const created = await store.create('owner', payloadClone())

    expect(await store.get('missing')).toBeUndefined()
    expect(errorCode(await captureRejection(store.start('missing', 'owner')))).toBe('WORKFLOW_NOT_FOUND')
    expect(errorCode(await captureRejection(store.delete('missing', 'owner')))).toBe('WORKFLOW_NOT_FOUND')
    expect(errorCode(await captureRejection(store.start(created.id, 'intruder')))).toBe('WORKFLOW_FORBIDDEN')
    expect(errorCode(await captureRejection(store.delete(created.id, 'intruder')))).toBe('WORKFLOW_FORBIDDEN')
    expect(await store.get(created.id)).toBeDefined()
  })

  it('delete 移除记录；list 支持按 userId 与 status 过滤', async () => {
    const store = new InMemoryWorkflowStore()
    const a = await store.create('alice', payloadClone())
    const b = await store.create('alice', { ...payloadClone(), title: 'A2' })
    const c = await store.create('bob', { ...payloadClone(), title: 'B1' })
    await store.start(b.id, 'alice')

    expect((await store.list()).map((item) => item.id)).toEqual([a.id, b.id, c.id])
    expect((await store.list({ userId: 'alice' })).map((item) => item.id)).toEqual([a.id, b.id])
    expect((await store.list({ status: 'running' })).map((item) => item.id)).toEqual([b.id])
    expect((await store.list({ userId: 'alice', status: 'draft' })).map((item) => item.id)).toEqual([a.id])

    await store.delete(a.id, 'alice')
    expect(await store.get(a.id)).toBeUndefined()
    expect((await store.list()).map((item) => item.id)).toEqual([b.id, c.id])

    const listed = await store.list({ userId: 'bob' })
    listed[0]!.title = 'mutated'
    expect((await store.get(c.id))?.title).toBe('B1')
  })

  it('create 校验 userId 与载荷', async () => {
    const store = new InMemoryWorkflowStore()
    expect(errorCode(await captureRejection(store.create('   ', payloadClone())))).toBe('INVALID_WORKFLOW_OWNER')
    expect(errorCode(await captureRejection(store.create('user-1', { ...payloadClone(), title: '  ' })))).toBe('INVALID_WORKFLOW_PAYLOAD')
    expect(errorCode(await captureRejection(store.create('user-1', { ...payloadClone(), nodes: null as unknown as WorkflowCreatePayload['nodes'] })))).toBe('INVALID_WORKFLOW_PAYLOAD')
    expect(await store.list()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// JsonFileExporter
// ---------------------------------------------------------------------------

describe('JsonFileExporter', () => {
  it('exportJson 创建目录并写入格式化 JSON', async () => {
    const base = await makeTempDir()
    const outputDir = path.join(base, 'nested', 'out')
    const exporter = createJsonFileExporter(outputDir)

    const written = await exporter.exportJson('sample', { hello: 'world', n: 1 })

    expect(written).toBe(path.join(outputDir, 'sample.json'))
    const raw = await readFile(written, 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    expect(raw).toContain('\n  "hello": "world"')
    expect(JSON.parse(raw)).toEqual({ hello: 'world', n: 1 })
    expect(exporter.outputDir).toBe(outputDir)
  })

  it('exportWorkflow / exportWorkflows 以工作流 ID 命名', async () => {
    const outputDir = await makeTempDir()
    const exporter = new JsonFileExporter({ outputDir, space: 0 })
    const stored = {
      id: 'wf-0007',
      userId: 'user-1',
      title: fixture.payload.title,
      status: 'running' as const,
      payload: payloadClone(),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }

    const single = await exporter.exportWorkflow(stored)
    expect(path.basename(single)).toBe('wf-0007.workflow.json')
    expect(storedWorkflowSchema.parse(JSON.parse(await readFile(single, 'utf8'))).id).toBe('wf-0007')

    const many = await exporter.exportWorkflows([stored, { ...stored, id: 'wf-0008' }])
    expect(many.map((file) => path.basename(file))).toEqual(['wf-0007.workflow.json', 'wf-0008.workflow.json'])
    expect((await readdir(outputDir)).sort()).toEqual(['wf-0007.workflow.json', 'wf-0008.workflow.json'])

    const custom = await exporter.exportWorkflow(stored, 'custom name')
    expect(path.basename(custom)).toBe('custom-name.json')
  })

  it('文件名被归一化到输出目录内，非法名称抛错', async () => {
    const base = await makeTempDir()
    const outputDir = path.join(base, 'out')
    const exporter = new JsonFileExporter({ outputDir })

    const written = await exporter.exportJson('../../evil name.json', { a: 1 })
    expect(path.dirname(written)).toBe(outputDir)
    expect(path.basename(written)).toBe('evil-name.json')
    expect(await readdir(outputDir)).toEqual(['evil-name.json'])
    expect(await readdir(base)).toEqual(['out'])

    expect(errorCode(await captureRejection(exporter.exportJson('///', { a: 1 })))).toBe('INVALID_EXPORT_FILE_NAME')
    expect(() => new JsonFileExporter({ outputDir: '  ' })).toThrowError(/outputDir/)
  })
})

// ---------------------------------------------------------------------------
// MockMediaPort
// ---------------------------------------------------------------------------

describe('MockMediaPort', () => {
  it('probeSourceVideo 返回默认估值，并解析 mock:// URL 上的时长与尺寸提示', async () => {
    const media = new MockMediaPort()
    expect(await media.probeSourceVideo('https://example.com/any.mp4')).toEqual({
      durationMs: 24_000,
      width: 1080,
      height: 1920,
      aspectRatio: '9:16',
    })

    expect(await media.probeSourceVideo('mock://video/demo?durationMs=14000&width=1920&height=1080')).toEqual({
      durationMs: 14_000,
      width: 1920,
      height: 1080,
      aspectRatio: '16:9',
    })

    expect(await media.probeSourceVideo('mock://video/demo?durationMs=9000&aspectRatio=4:3')).toEqual({
      durationMs: 9000,
      width: 1080,
      height: 1920,
      aspectRatio: '4:3',
    })

    // Invalid hints fall back to defaults.
    expect(await media.probeSourceVideo('mock://video/demo?durationMs=-5&aspectRatio=wide&width=abc')).toEqual({
      durationMs: 24_000,
      width: 1080,
      height: 1920,
      aspectRatio: '9:16',
    })

    expect(errorCode(await captureRejection(media.probeSourceVideo('   ')))).toBe('INVALID_MEDIA_URL')
  })

  it('构造函数选项与 portraitExtractionConcurrency 透传', async () => {
    const media = new MockMediaPort({ durationMs: 9000, width: 720, height: 720, aspectRatio: '1:1', portraitExtractionConcurrency: 2 })
    expect(media.portraitExtractionConcurrency).toBe(2)
    expect(await media.probeSourceVideo('mock://video/x')).toEqual({
      durationMs: 9000,
      width: 720,
      height: 720,
      aspectRatio: '1:1',
    })
  })

  it('clipSegments 生成确定性 mock://clips URL 并保留分段信息', async () => {
    const media = new MockMediaPort()
    const url = 'mock://video/clip-source?durationMs=10000'
    const segments = [
      { sourceVideoUrl: url, startMs: 0, endMs: 3000, reason: 'first' },
      { sourceVideoUrl: '   ', startMs: 3000, endMs: 5500 },
    ]

    const first = await media.clipSegments(url, segments)
    const second = await media.clipSegments(url, segments)
    const other = await media.clipSegments('mock://video/another-source', segments)

    expect(first).toEqual(second)
    expect(first).toHaveLength(2)
    expect(first[0]).toMatchObject({
      sourceVideoUrl: url,
      startMs: 0,
      endMs: 3000,
      reason: 'first',
      durationSeconds: 3,
    })
    expect(first[0]?.clipUrl).toMatch(/^mock:\/\/clips\/[0-9a-f]{8}\/0-3000\.mp4$/)
    expect(first[1]?.sourceVideoUrl).toBe(url)
    expect(first[1]?.clipUrl).toMatch(/^mock:\/\/clips\/[0-9a-f]{8}\/3000-5500\.mp4$/)
    expect(first[1]?.durationSeconds).toBe(3)
    expect(first[0]?.clipUrl).not.toBe(other[0]?.clipUrl)

    expect(errorCode(await captureRejection(media.clipSegments('', segments)))).toBe('INVALID_MEDIA_URL')
  })

  it('extractDenseFrames / extractFrameAtTimestamps 返回确定性的内联 SVG 占位帧', async () => {
    const media = new MockMediaPort()
    const frames = await media.extractDenseFrames('mock://video/frames', 15)

    expect(frames).toHaveLength(15)
    expect(frames.every((frame) => frame.startsWith('data:image/svg+xml;charset=utf-8,'))).toBe(true)
    expect(frames).toEqual(await media.extractDenseFrames('mock://video/frames', 15))

    const decodedFirst = decodeURIComponent(frames[0]!.replace('data:image/svg+xml;charset=utf-8,', ''))
    const decodedLast = decodeURIComponent(frames[14]!.replace('data:image/svg+xml;charset=utf-8,', ''))
    expect(decodedFirst).toContain('<svg')
    expect(decodedFirst).toContain('MOCK FRAME 1/15')
    expect(decodedLast).toContain('MOCK FRAME 15/15')
    expect(frames[0]!.length).toBeLessThan(1500)
    expect(await media.extractDenseFrames('mock://video/frames', 0)).toEqual([])

    const stills = await media.extractFrameAtTimestamps('mock://video/frames', [0, 1500, 9000])
    expect(stills).toHaveLength(3)
    expect(stills.every((still) => still.startsWith('data:image/svg+xml;charset=utf-8,'))).toBe(true)
    expect(decodeURIComponent(stills[1]!.replace('data:image/svg+xml;charset=utf-8,', ''))).toContain('MOCK 1500ms 2/3')
    expect(await media.extractFrameAtTimestamps('mock://video/frames', [])).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// defaultModelSelector
// ---------------------------------------------------------------------------

function selectionInput(overrides: Partial<ShortDramaStoryboardModelSelectionInput> = {}): ShortDramaStoryboardModelSelectionInput {
  return {
    userId: 'user-1',
    duration: 5,
    forceTaskType: 'IMAGE_TO_VIDEO',
    hasPrimaryImage: true,
    shots: [
      { stage: 'Opening', prompt: 'p1' },
      { stage: 'Setup', prompt: 'p2' },
      { stage: 'Conflict', prompt: 'p3' },
      { stage: 'Ending', prompt: 'p4' },
    ],
    ...overrides,
  }
}

describe('defaultModelSelector', () => {
  it('默认目录为中性 mock 模型，按镜头策略确定性分配并估算成本', async () => {
    expect(DEFAULT_MODEL_CATALOG.map((entry) => entry.value)).toEqual(['mock-video-standard', 'mock-video-pro'])
    expect(defaultModelSelector).toBeDefined()

    const plan = await defaultModelSelector.planStoryboardVideo(selectionInput())
    const again = await defaultModelSelector.planStoryboardVideo(selectionInput())

    expect(plan).toEqual(again)
    expect(plan.taskType).toBe('IMAGE_TO_VIDEO')
    expect(plan.selectedModel).toEqual({ value: 'mock-video-standard', label: 'Mock Video Standard', cost: 6 })
    expect(plan.alternatives).toEqual([{ value: 'mock-video-pro', label: 'Mock Video Pro', cost: 12 }])
    expect(plan.shotModelPlan.map((shot) => shot.strategy)).toEqual(['default', 'transition', 'transition', 'hero'])
    expect(plan.shotModelPlan.map((shot) => shot.selectedModel.value)).toEqual([
      'mock-video-standard',
      'mock-video-standard',
      'mock-video-standard',
      'mock-video-pro',
    ])
    expect(plan.shotModelPlan.map((shot) => shot.estimatedCost)).toEqual([6, 6, 6, 12])
    expect(plan.shotModelPlan.map((shot) => shot.stage)).toEqual(['Opening', 'Setup', 'Conflict', 'Ending'])
    expect(plan.shotModelPlan.every((shot) => shot.reason.length > 0)).toBe(true)
    expect(plan.estimatedCost).toBe(30)
    expect(plan.perShotEstimatedCost).toBe(7.5)
    expect(plan.balance).toBe(1000)
    expect(plan.hasEnoughBalance).toBe(true)
    expect(plan.reason).toContain('4 shot(s) x 5s')
  })

  it('尊重 selectedModel；未知模型回落到默认模型；成本随镜头时长缩放', async () => {
    const pro = await defaultModelSelector.planStoryboardVideo(selectionInput({ selectedModel: 'mock-video-pro' }))
    expect(pro.selectedModel.value).toBe('mock-video-pro')
    expect(pro.shotModelPlan.map((shot) => shot.selectedModel.value)).toEqual([
      'mock-video-pro',
      'mock-video-pro',
      'mock-video-pro',
      'mock-video-pro',
    ])
    expect(pro.alternatives.map((option) => option.value)).toEqual(['mock-video-standard'])
    expect(pro.estimatedCost).toBe(48)
    expect(pro.perShotEstimatedCost).toBe(12)

    const fallback = await defaultModelSelector.planStoryboardVideo(selectionInput({ selectedModel: 'unknown-model' }))
    expect(fallback.selectedModel.value).toBe('mock-video-standard')

    const longer = await defaultModelSelector.planStoryboardVideo(selectionInput({
      duration: 10,
      shots: [{ stage: 'Only', prompt: 'p' }],
    }))
    expect(longer.shotModelPlan).toHaveLength(1)
    expect(longer.shotModelPlan[0]?.strategy).toBe('hero')
    expect(longer.shotModelPlan[0]?.selectedModel.value).toBe('mock-video-pro')
    expect(longer.shotModelPlan[0]?.estimatedCost).toBe(24)
    expect(longer.perShotEstimatedCost).toBe(24)
  })

  it('支持自定义目录、默认模型与余额', async () => {
    const selector = createDefaultModelSelector({
      catalog: [{ value: 'model-a', label: 'Model A', cost: 10 }],
      defaultModel: 'model-a',
      balance: 5,
    })
    const plan = await selector.planStoryboardVideo(selectionInput({
      shots: [{ stage: 'One', prompt: 'p' }, { stage: 'Two', prompt: 'p' }],
      forceTaskType: 'VIDEO_TO_VIDEO',
    }))

    expect(plan.taskType).toBe('VIDEO_TO_VIDEO')
    expect(plan.selectedModel.value).toBe('model-a')
    expect(plan.alternatives).toEqual([])
    expect(plan.shotModelPlan.map((shot) => shot.estimatedCost)).toEqual([10, 10])
    expect(plan.estimatedCost).toBe(20)
    expect(plan.perShotEstimatedCost).toBe(10)
    expect(plan.balance).toBe(5)
    expect(plan.hasEnoughBalance).toBe(false)
  })

  it('validateReferenceFixedModel 校验模型 ID 与分辨率', async () => {
    expect(defaultModelSelector.validateReferenceFixedModel({ modelId: 'mock-video-pro' })).toBeUndefined()
    expect(defaultModelSelector.validateReferenceFixedModel({ modelId: 'mock-video-pro', preferredVideoResolution: '1080p' })).toBeUndefined()

    expect(errorCode(await captureRejection(Promise.resolve().then(() => defaultModelSelector.validateReferenceFixedModel({ modelId: '  ' }))))).toBe('INVALID_MODEL')
    expect(errorCode(await captureRejection(Promise.resolve().then(() => defaultModelSelector.validateReferenceFixedModel({ modelId: 'm', preferredVideoResolution: '4k' }))))).toBe('INVALID_RESOLUTION')

    const strict = createDefaultModelSelector({ allowedResolutions: ['720p'] })
    expect(() => strict.validateReferenceFixedModel({ modelId: 'm', preferredVideoResolution: '1080p' })).toThrowError(/1080p/)
    expect(() => strict.validateReferenceFixedModel({ modelId: 'm', preferredVideoResolution: '720p' })).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// MockLlmPort
// ---------------------------------------------------------------------------

describe('MockLlmPort', () => {
  it('按规划模式返回确定性合法 JSON，并记录每次调用', async () => {
    const llm = new MockLlmPort()
    const zhMessages: LlmMessage[] = [
      { role: 'system', content: '你是 Shotgraph 的短剧导演策划助手。必须拆成 4 段连续镜头，每段大约 8 秒。' },
      { role: 'user', content: '故事内容：雨夜重逢' },
    ]

    const first = extractJsonObject(await llm.invokeStoryboardPlan(zhMessages))
    const second = extractJsonObject(await llm.invokeStoryboardPlan(zhMessages))

    expect(first).toEqual(second)
    expect(first.title).toBe('宿舍夜谈')
    expect(first.characters).toEqual(['林小满', '陈学长', '老板娘'])
    expect(first.shotPlan).toHaveLength(4)
    expect(first.beats).toHaveLength(4)
    const shots = first.shotPlan as Array<Record<string, unknown>>
    expect(shots.map((shot) => shot.characterNames)).toEqual([
      ['林小满'],
      ['陈学长', '老板娘'],
      ['老板娘'],
      ['林小满', '陈学长'],
    ])
    expect(shots.every((shot) => typeof shot.renderPrompt === 'string' && (shot.renderPrompt as string).length > 10)).toBe(true)
    expect(llm.calls).toHaveLength(2)
    expect(llm.calls[0]).toEqual(zhMessages)

    const six = extractJsonObject(await llm.invokeStoryboardPlan([
      { role: 'system', content: '你是 Shotgraph 的短剧导演策划助手。必须拆成 6 段连续镜头。' },
      { role: 'user', content: '故事内容：x' },
    ]))
    expect(six.shotPlan).toHaveLength(6)

    const showcase = extractJsonObject(await llm.invokeStoryboardPlan([
      { role: 'system', content: '你是 Shotgraph 的人物 / 角色展示短片策划助手。必须拆成 4 段连续镜头。' },
      { role: 'user', content: '主体展示需求：黑衣女特工在雨夜天台完成展示' },
    ]))
    expect(showcase.characters).toEqual(['黑衣女特工'])
    expect((showcase.shotPlan as Array<Record<string, unknown>>).map((shot) => shot.stage)).toEqual([
      '亮相镜头',
      '行进展示',
      '标志动作',
      '定格收尾',
    ])
  })

  it('英文模板返回英文内容', async () => {
    const llm = new MockLlmPort()
    const parsed = extractJsonObject(await llm.invokeStoryboardPlan([
      { role: 'system', content: "You are Shotgraph's storyboard planning assistant.\nSplit the story into exactly 6 consecutive shots of about 10 seconds each." },
      { role: 'user', content: 'Story: a reunion at night' },
    ]))

    expect(parsed.title).toBe('Dorm Night Talk')
    expect(parsed.characters).toEqual(['Lin Xiaoman', 'Chen', 'Landlady'])
    const shots = parsed.shotPlan as Array<Record<string, unknown>>
    expect(shots).toHaveLength(6)
    expect(shots[1]?.characterNames).toEqual(['Chen', 'Landlady'])
    expect(String(shots[0]?.renderPrompt)).toContain('Opening shot')
  })

  it('invokePlotParse 按提示词中的窗口切分连续分段并返回完整分析', async () => {
    const llm = new MockLlmPort()
    const messages: LlmMessage[] = [
      { role: 'system', content: '你是 Shotgraph 的参考视频剧情解析与视频编辑方案助手。' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请分析参考视频，但只输出窗口 0ms 到 12000ms 范围内的分段。\n替换目标：把主角换成新人' },
          { type: 'video_url', video_url: { url: 'mock://video/x' } },
        ],
      },
    ]

    const parsed = extractJsonObject(await llm.invokePlotParse(messages))
    const segments = parsed.segments as Array<Record<string, unknown>>

    expect(parsed.totalDurationMs).toBe(12_000)
    expect(parsed.overallSummary).toBeTruthy()
    expect(parsed.relationshipSummary).toBeTruthy()
    expect(parsed.rhythmSummary).toBeTruthy()
    expect(parsed.endingBeat).toBeTruthy()
    expect(parsed.keepRules).toHaveLength(2)
    expect(parsed.replaceIntent).toBe('把主角换成新人')
    expect(parsed.characters).toHaveLength(2)
    expect(segments.map((segment) => `${segment.startMs}-${segment.endMs}`)).toEqual([
      '0-3000',
      '3000-6000',
      '6000-9000',
      '9000-12000',
    ])
    for (const segment of segments) {
      expect(segment.summary).toBeTruthy()
      expect(segment.action).toBeTruthy()
      expect(segment.renderPrompt).toBeTruthy()
      expect(segment.editInstruction).toBeTruthy()
      expect(segment.sourceSummary).toBeTruthy()
      expect((segment.characterIds as string[]).length).toBeGreaterThan(0)
    }

    const shifted = extractJsonObject(await llm.invokePlotParse([
      { role: 'system', content: '你是 Shotgraph 的参考视频剧情解析与视频编辑方案助手。' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '只输出窗口 2000ms 到 8000ms 范围内的分段。' },
          { type: 'video_url', video_url: { url: 'mock://video/x' } },
        ],
      },
    ]))
    expect(shifted.totalDurationMs).toBe(6000)
    expect((shifted.segments as Array<Record<string, unknown>>).map((segment) => `${segment.startMs}-${segment.endMs}`)).toEqual([
      '2000-4000',
      '4000-6000',
      '6000-8000',
    ])

    const tooShort = await captureRejection(llm.invokePlotParse([
      { role: 'system', content: '你是 Shotgraph 的参考视频剧情解析与视频编辑方案助手。' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '只输出窗口 0ms 到 2000ms 范围内的分段。' },
          { type: 'video_url', video_url: { url: 'mock://video/x' } },
        ],
      },
    ]))
    expect((tooShort as Error).message).toContain('too short')
  })

  it('路由角色抽取、新故事规划与分段提示词润色', async () => {
    const llm = new MockLlmPort()

    const extraction = extractJsonObject(await llm.invokeStoryboardPlan([
      { role: 'system', content: '你是 Shotgraph 的视频角色分离助手。' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '以下是从一段视频中均匀抽取的 3 帧画面。' },
          { type: 'image_url', image_url: { url: 'data:image/svg+xml,one' } },
          { type: 'image_url', image_url: { url: 'data:image/svg+xml,two' } },
          { type: 'image_url', image_url: { url: 'data:image/svg+xml,three' } },
        ],
      },
    ]))
    expect(extraction.characters).toHaveLength(2)
    expect((extraction.characters as Array<Record<string, unknown>>)[0]?.bestFrameIndices).toEqual([1, 4, 9])
    expect(extraction.worldContext).toBeTruthy()

    const story = extractJsonObject(await llm.invokeStoryboardPlan([
      { role: 'system', content: '你是 Shotgraph 的短剧创作助手。' },
      { role: 'user', content: '可用角色：\n- character-1: 林小满\n- character-2: 陈学长\n用户需求：新故事' },
    ]))
    const storyShots = story.shotPlan as Array<Record<string, unknown>>
    expect(story.title).toBe('夜行新章')
    expect(storyShots.map((shot) => shot.durationSeconds)).toEqual([5, 5, 6, 4])
    expect(storyShots.map((shot) => shot.characterIds)).toEqual([
      ['character-1', 'character-2'],
      ['character-1', 'character-2'],
      ['character-1', 'character-2'],
      ['character-1', 'character-2'],
    ])
    expect(storyShots[2]?.dialogue).toBeTruthy()
    expect(storyShots[0]?.dialogue).toBeUndefined()

    const segmentPrompts = extractJsonObject(await llm.invokeStoryboardPlan([
      { role: 'system', content: '你是 Shotgraph 的参考成片改编提示词助手。' },
      { role: 'user', content: '改写要求：雨夜重逢\n固定段数：3\n片段信息：' },
    ]))
    const prompts = segmentPrompts.prompts as string[]
    expect(prompts).toHaveLength(3)
    expect(prompts[0]).toContain('雨夜重逢')
    expect(prompts[2]).toContain('第 3 段')

    const enSegmentPrompts = extractJsonObject(await llm.invokeStoryboardPlan([
      { role: 'system', content: "You are Shotgraph's prompt planner for reference-fixed edits." },
      { role: 'user', content: 'Rewrite request: rainy reunion\nSegment count: 2' },
    ]))
    const enPrompts = enSegmentPrompts.prompts as string[]
    expect(enPrompts).toHaveLength(2)
    expect(enPrompts[1]).toContain('rainy reunion')
    expect(enPrompts[1]).toContain('(segment 2)')
    expect(llm.calls).toHaveLength(4)
  })

  it('respond 钩子可覆盖或回退内置路由，抛错会向上传播且调用仍被记录', async () => {
    const custom = new MockLlmPort({
      respond: (_messages, callIndex) => (callIndex === 0 ? 'custom-response' : undefined),
    })
    const messages: LlmMessage[] = [
      { role: 'system', content: '你是 Shotgraph 的短剧导演策划助手。必须拆成 4 段连续镜头。' },
      { role: 'user', content: '故事内容：x' },
    ]

    expect(await custom.invokeStoryboardPlan(messages)).toBe('custom-response')
    const fallback = extractJsonObject(await custom.invokeStoryboardPlan(messages))
    expect(fallback.shotPlan).toHaveLength(4)
    expect(custom.calls).toHaveLength(2)

    const failing = new MockLlmPort({
      respond: () => {
        throw new Error('mock llm failure')
      },
    })
    const error = await captureRejection(failing.invokeStoryboardPlan(messages))
    expect((error as Error).message).toBe('mock llm failure')
    expect(failing.calls).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// createMockPorts + schemas
// ---------------------------------------------------------------------------

describe('createMockPorts and schema validation', () => {
  it('createMockPorts 返回完整的离线端口集合', async () => {
    const ports = createMockPorts()
    expect(ports.llm).toBeInstanceOf(MockLlmPort)
    expect(ports.media).toBeInstanceOf(MockMediaPort)
    expect(ports.workflow).toBeInstanceOf(InMemoryWorkflowStore)
    expect(typeof ports.modelSelection.planStoryboardVideo).toBe('function')
    expect(await ports.workflow.list()).toEqual([])
  })

  it('workflowCreatePayloadSchema 接受真实物化产物并拒绝非法节点图', () => {
    const payload = payloadClone()
    expect(workflowCreatePayloadSchema.parse(payload)).toEqual(payload)

    const badType = payloadClone()
    ;(badType.nodes[0] as { type: string }).type = 'hologram'
    expect(workflowCreatePayloadSchema.safeParse(badType).success).toBe(false)

    const emptyNodes = payloadClone()
    emptyNodes.nodes = []
    expect(workflowCreatePayloadSchema.safeParse(emptyNodes).success).toBe(false)

    const badRatio = payloadClone()
    ;(badRatio.project as { aspectRatio: string }).aspectRatio = '5:4'
    expect(workflowCreatePayloadSchema.safeParse(badRatio).success).toBe(false)
  })

  it('storedWorkflowSchema / qaReportSchema / shortDramaPlanResultSchema 校验真实产物', () => {
    const stored = {
      id: 'wf-0001',
      userId: 'user-1',
      title: fixture.payload.title,
      description: fixture.payload.description,
      status: 'running',
      payload: payloadClone(),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      startedAt: '2026-01-01T00:00:01.000Z',
      summary: { id: 'wf-0001', title: fixture.payload.title, status: 'running', runStatus: 'queued' },
    }
    const parsedStored = storedWorkflowSchema.parse(stored)
    expect(parsedStored.payload.nodes).toHaveLength(11)
    expect(storedWorkflowSchema.safeParse({ ...stored, status: 'weird' }).success).toBe(false)
    expect(storedWorkflowSchema.safeParse({ ...stored, title: '' }).success).toBe(false)

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime: fixture.runtime })
    const parsedReport = qaReportSchema.parse(report)
    expect(parsedReport.passed).toBe(true)
    expect(parsedReport.rules).toHaveLength(5)
    expect(qaReportSchema.safeParse({ ...report, score: 150 }).success).toBe(false)
    expect(qaReportSchema.safeParse({ ...report, rules: [{ ruleId: 'made-up' }] }).success).toBe(false)

    const parsedPlan = shortDramaPlanResultSchema.parse(fixture.plan)
    expect(parsedPlan.title).toBe(fixture.plan.title)
    expect(parsedPlan.shotPlan).toHaveLength(6)
    expect(parsedPlan.selectedModel.value).toBe('mock-video-standard')
    expect(shortDramaPlanResultSchema.safeParse({ ...fixture.plan, shotPlan: 'nope' }).success).toBe(false)
  })
})
