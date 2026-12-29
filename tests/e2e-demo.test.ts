/**
 * End-to-end offline demo: all four paths, QA gate, bounded rework loop, schema-validated JSON
 * artifacts and the self-contained HTML preview.
 */
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runDemo, type DemoReport } from '../examples/demo'
import {
  materializeAiShortStoryboard,
  nodeFingerprint,
  planWorkflowRerun,
  qaReportSchema,
  shortDramaPlanResultSchema,
  storedWorkflowSchema,
  verifyStoryboardWorkflow,
  type QaNodeRuntime,
  type WorkflowCharacter,
} from '../src/index'

let outputDir: string
let report: DemoReport

beforeAll(async () => {
  outputDir = await mkdtemp(path.join(os.tmpdir(), 'shotgraph-demo-e2e-'))
  report = await runDemo({ outputDir })
})

afterAll(async () => {
  await rm(outputDir, { recursive: true, force: true })
})

async function readJson(name: string): Promise<unknown> {
  return JSON.parse(await readFile(path.join(outputDir, name), 'utf8')) as unknown
}

describe('offline demo — four paths', () => {
  it('四条路径全部通过 QA 且节点/边数量符合预期', () => {
    expect(report.modes.map((result) => result.mode)).toEqual([
      'original',
      'reference_video',
      'video_inspired',
      'reference_fixed',
    ])
    expect(report.modes.map((result) => result.stored.id)).toEqual(['wf-0001', 'wf-0002', 'wf-0003', 'wf-0004'])
    expect(report.modes.map((result) => result.stored.status)).toEqual(['running', 'running', 'running', 'running'])
    expect(report.modes.map((result) => result.stored.payload.project.workflowMode)).toEqual([
      'ai_short',
      'ai_short',
      'ai_short_video_inspired',
      'ai_short_reference_fixed',
    ])
    expect(report.modes.map((result) => result.stored.payload.nodes.length)).toEqual([11, 5, 10, 4])
    expect(report.modes.map((result) => result.stored.payload.edges.length)).toEqual([21, 4, 9, 3])
    expect(report.modes.map((result) => result.stored.payload.shots.length)).toEqual([6, 4, 4, 3])

    for (const result of report.modes) {
      expect(result.qa.passed).toBe(true)
      expect(result.qa.score).toBe(100)
      expect(result.qa.issues).toEqual([])
      expect(result.qa.rules.every((rule) => rule.passed && !rule.skipped)).toBe(true)
      expect(result.previewFrames).toHaveLength(result.stored.payload.shots.length)
      expect(result.previewFrames.every((frame) => frame.startsWith('data:image/svg+xml;charset=utf-8,'))).toBe(true)
      expect(Object.keys(result.runtime).length).toBeGreaterThan(0)
    }
  })

  it('original 路径：角色卡 + 主视觉 + 6 个视频节点 + compose，@图片N 与 image_urls 对齐', () => {
    const original = report.modes[0]!
    const payload = original.stored.payload
    expect(original.plan?.shotPlan).toHaveLength(6)
    expect(payload.title).toBe('Shotgraph - 宿舍夜谈')
    expect(payload.nodes.filter((node) => node.type === 'image').map((node) => node.id)).toEqual([
      'charcard-1',
      'charcard-2',
      'charcard-3',
      'ai-short-primary-image',
    ])

    const video1 = payload.nodes.find((node) => node.id === 'video-shot-1')!
    expect(video1.config.image_urls).toEqual(['{{charcard-1.output_url}}'])
    expect(video1.config.prompt).toContain('@图片1林小满')

    const video2 = payload.nodes.find((node) => node.id === 'video-shot-2')!
    expect(video2.config.image_urls).toEqual(['{{charcard-2.output_url}}', '{{charcard-3.output_url}}'])
    expect(video2.config.prompt).toContain('@图片1陈学长')
    expect(video2.config.prompt).toContain('@图片2老板娘')

    expect(payload.nodes.find((node) => node.id === 'video-shot-6')?.config.model).toBe('mock-video-pro')
    expect(original.tokensByShot.flat()).toContain('@图片1林小满')
    expect(original.tokensByShot.flat()).toContain('@图片2老板娘')
    expect(original.tokensByShot.every((tokens) => tokens.length > 0)).toBe(true)
  })

  it('reference_video 路径：video-edit 节点使用裁剪片段与原片分析提示词', () => {
    const reference = report.modes[1]!
    const payload = reference.stored.payload
    expect(payload.project.referenceVideoUrl).toBe('mock://video/night-campus?durationMs=16000&aspectRatio=9:16')
    expect(payload.project.selectedWindowStartMs).toBe(0)
    expect(payload.project.selectedWindowDurationMs).toBe(12_000)
    expect(payload.project.targetDuration).toBe(12)
    expect(payload.shots.map((shot) => shot.duration)).toEqual([3, 3, 3, 3])

    const videos = payload.nodes.filter((node) => node.type === 'video')
    expect(videos).toHaveLength(4)
    for (const node of videos) {
      expect(node.config.mode).toBe('video-edit')
      expect(node.config.sourceVideoUrl).toMatch(/^mock:\/\/clips\//)
      expect(node.config.prompt).toContain('这是参考视频分段编辑镜头')
      expect(node.config.prompt).toContain('保留规则')
    }
    expect(reference.tokensByShot.flat()).toEqual([])
    expect(reference.plan?.referenceCast?.map((character) => character.name)).toEqual(['林小满', '陈学长'])
  })

  it('video_inspired 路径：角色肖像注入 image 节点，台词生成 audio 节点', () => {
    const inspired = report.modes[2]!
    const payload = inspired.stored.payload
    expect(payload.project.preferredImageModel).toBe('mock-image-v1')
    expect(payload.project.referenceVideoUrl).toBeUndefined()
    expect(payload.shots.map((shot) => shot.duration)).toEqual([5, 5, 6, 4])

    const images = payload.nodes.filter((node) => node.type === 'image')
    expect(images).toHaveLength(4)
    expect(images.every((node) => node.config.model === 'mock-image-v1')).toBe(true)
    expect(images.every((node) => (node.config.image_urls?.length ?? 0) === 2)).toBe(true)
    expect(images.every((node) => node.config.image_urls?.every((url) => url.startsWith('data:image/svg+xml')))).toBe(true)

    const audio = payload.nodes.filter((node) => node.type === 'audio')
    expect(audio).toHaveLength(1)
    expect(audio[0]?.id).toBe('audio-shot-3')
    expect(audio[0]?.config.script).toBe('这一次，换我先开口。')
    expect(payload.nodes.find((node) => node.id === 'video-shot-3')?.config.audio_url).toBe('{{audio-shot-3.audio_url}}')
    expect(inspired.runtime['audio-shot-3']?.status).toBe('succeeded')
    expect(inspired.tokensByShot.flat()).toEqual([])
  })

  it('reference_fixed 路径：14 秒源片切成 5+5+4 秒固定模板，角色为空', () => {
    const fixed = report.modes[3]!
    const payload = fixed.stored.payload
    expect(fixed.plan).toBeUndefined()
    expect(payload.characters).toEqual([])
    expect(payload.shots.map((shot) => shot.duration)).toEqual([5, 5, 4])
    expect(payload.shots.map((shot) => `${shot.referenceSegment?.startMs}-${shot.referenceSegment?.endMs}`)).toEqual([
      '0-5000',
      '5000-10000',
      '10000-14000',
    ])
    expect(payload.project.preferredVideoModel).toBe('mock-video-pro')
    expect(payload.project.preferredVideoResolution).toBe('1080p')
    const videos = payload.nodes.filter((node) => node.type === 'video')
    expect(videos.map((node) => node.config.duration)).toEqual([5, 5, 4])
    expect(fixed.tokensByShot.flat()).toEqual([])
  })
})

describe('offline demo — bounded rework loop', () => {
  it('注入失败镜头 → round 0 检出 3 个错误 → 自动返工 → round 1 通过', () => {
    const rework = report.rework
    expect(rework.sourceMode).toBe('original')
    expect(rework.workflowId).toBe('wf-0001')
    expect(rework.maxRounds).toBe(2)
    expect(rework.injectedDefect).toContain('video-shot-5')
    expect(rework.result.passed).toBe(true)
    expect(rework.result.stoppedReason).toBe('passed')
    expect(rework.result.reworkAttempts).toBe(1)
    expect(rework.result.totalRounds).toBe(2)

    const [round0, round1] = rework.result.history
    expect(round0?.round).toBe(0)
    expect(round0?.reworkTriggered).toBe(true)
    expect(round0?.report.passed).toBe(false)
    expect(round0?.report.score).toBe(40)
    expect(round0?.report.stats.errors).toBe(3)
    expect(round0?.report.issues.map((issue) => issue.code).sort()).toEqual([
      'compose-input-not-ready',
      'runtime-status-failed',
      'video-output-missing',
    ])
    expect(round0?.report.issues.every((issue) => issue.nodeId === 'video-shot-5')).toBe(true)

    expect(round1?.round).toBe(1)
    expect(round1?.reworkTriggered).toBe(false)
    expect(round1?.report.passed).toBe(true)
    expect(round1?.report.score).toBe(100)
    expect(rework.result.final.runtime['video-shot-5']).toEqual({
      status: 'succeeded',
      outputUrl: expect.stringMatching(/^mock:\/\/clips\/[0-9a-f]{8}\/0-10000\.mp4\?run=attempt-1$/),
    })
    expect(rework.result.final.runtime['compose-final']?.outputUrl).toBe('mock://exports/compose-final-attempt-1.mp4')
    // The healthy original runtime used by the other paths was never mutated.
    expect(report.modes[0]?.runtime['video-shot-5']?.status).toBe('succeeded')
    expect(report.modes[0]?.runtime['video-shot-5']?.outputUrl).toBe(rework.result.final.runtime['video-shot-5']?.outputUrl)
  })

  it('规划器驱动返工：只重跑 plan.rerun 指出的节点，复用其余成功节点', () => {
    const rework = report.rework
    // The failed attempt recorded five healthy shots whose inputs are unchanged, so only the
    // failed shot and the compose that consumes it are planned to rerun.
    expect(rework.plannedReruns).toEqual([['video-shot-5', 'compose-final']])
    expect(rework.attempt.runId).toBe('run-original-0001')
    expect(rework.attempt.workflowId).toBe('wf-0001')
    expect(rework.attempt.attemptNumber).toBe(1)
    expect(rework.attempt.nodes['video-shot-5']).toMatchObject({ status: 'failed', error: 'mock render timeout' })
    expect(rework.attempt.nodes['video-shot-5']?.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    for (const card of ['charcard-1', 'charcard-2', 'charcard-3', 'ai-short-primary-image']) {
      expect(rework.attempt.nodes[card]?.status).toBe('succeeded')
      expect(rework.attempt.nodes[card]?.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    }
    // The rework result only replaced the planned nodes; the re-run shot and export received new
    // attempt-1 artifact references while the four image cards kept their original recorded URLs
    // (they were not regenerated).
    const finalRuntime = rework.result.final.runtime
    expect(finalRuntime['video-shot-5']?.status).toBe('succeeded')
    expect(finalRuntime['video-shot-5']?.outputUrl).toBe(report.modes[0]?.runtime['video-shot-5']?.outputUrl)
    expect(finalRuntime['compose-final']?.status).toBe('succeeded')
    for (const card of ['charcard-1', 'charcard-2', 'charcard-3', 'ai-short-primary-image']) {
      expect(finalRuntime[card]?.outputUrl).toBe(report.modes[0]?.runtime[card]?.outputUrl)
    }
  })

  it('修复第5镜与合成后：同一尝试原地续记（attemptNumber 不变），未改节点原样保留', () => {
    const rework = report.rework
    const before = rework.attempt
    const after = rework.repairedAttempt
    // Same workflow attempt: runId and attemptNumber are not bumped by a local retry.
    expect(after.runId).toBe(before.runId)
    expect(after.workflowId).toBe(before.workflowId)
    expect(after.attemptNumber).toBe(1)
    // The 9 unchanged nodes keep the exact recorded evidence (same object, same fingerprint, same URL).
    const unchanged = ['charcard-1', 'charcard-2', 'charcard-3', 'ai-short-primary-image', 'video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4', 'video-shot-6']
    for (const nodeId of unchanged) {
      expect(after.nodes[nodeId], nodeId).toBe(before.nodes[nodeId])
      expect(after.nodes[nodeId]?.fingerprint).toBe(before.nodes[nodeId]?.fingerprint)
    }
    // Only the two rerun nodes carry new succeeded evidence.
    for (const nodeId of ['video-shot-5', 'compose-final']) {
      expect(before.nodes[nodeId]).not.toBe(after.nodes[nodeId])
      expect(after.nodes[nodeId]?.status).toBe('succeeded')
      expect(after.nodes[nodeId]?.fingerprint).toMatch(/^[0-9a-f]{64}$/)
      expect(after.nodes[nodeId]?.fingerprint).toBe(rework.result.final.runtime[nodeId] ? nodeFingerprint({ ...report.modes[0]!.stored.payload, id: 'wf-0001' }, nodeId, 1) : undefined)
    }
    expect(before.nodes['video-shot-5']?.status).toBe('failed')
    // Compose recorded the new concat slot for the repaired shot, and the card slots as before.
    expect(after.nodes['compose-final']?.inputs?.['inputNodeIds[4]']).toBe(rework.result.final.runtime['video-shot-5']?.outputUrl)
    expect(after.nodes['compose-final']?.inputs?.['inputNodeIds[0]']).toBe(rework.result.final.runtime['video-shot-1']?.outputUrl)
  })

  it('修复完成后零改动再规划：有效的计划、0 重跑、11 复用（含 9 个未改节点）', () => {
    const plan = report.rework.postReworkPlan
    expect(plan.valid).toBe(true)
    expect(plan.blockers).toEqual([])
    expect(plan.blocked).toEqual([])
    expect(plan.rerun).toEqual([])
    expect(plan.counts).toEqual({ nodes: 11, rerun: 0, reuse: 11, blocked: 0, skipped: 0 })
    expect(plan.reuse).toEqual([
      'charcard-1', 'charcard-2', 'charcard-3', 'ai-short-primary-image',
      'video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4', 'video-shot-5', 'video-shot-6',
      'compose-final',
    ])
    expect(plan.reuse.filter((id) => id !== 'video-shot-5' && id !== 'compose-final')).toHaveLength(9)
    for (const node of plan.nodes) {
      expect(node.action, node.nodeId).toBe('reuse')
      expect(node.reasons, node.nodeId).toEqual([])
    }
    // Planning is deterministic: the same inputs give the same zero-rerun plan again.
    const again = planWorkflowRerun(
      { ...report.modes[0]!.stored.payload, id: 'wf-0001' },
      report.rework.repairedAttempt,
      report.rework.result.finalReport,
    )
    expect(again).toEqual(plan)
    // A real edit after the repair still invalidates only shot 2 and the compose that consumes it.
    const edited = structuredClone(report.modes[0]!.stored.payload)
    edited.nodes.find((node) => node.id === 'video-shot-2')!.config.prompt = 'A changed prompt for shot two after the repair.'
    const afterEdit = planWorkflowRerun({ ...edited, id: 'wf-0001' }, report.rework.repairedAttempt, report.rework.result.finalReport)
    expect(afterEdit.rerun).toEqual(['video-shot-2', 'compose-final'])
    expect(afterEdit.reuse).toHaveLength(9)
  })

  it('runDemo 自身在 5 秒内完成', () => {
    expect(report.durationMs).toBeGreaterThan(0)
    expect(report.durationMs).toBeLessThan(5000)
  })
})

describe('offline demo — artifacts on disk', () => {
  const expectedFiles = [
    'original.plan.json',
    'original.workflow.json',
    'original.qa.json',
    'reference_video.plan.json',
    'reference_video.workflow.json',
    'reference_video.qa.json',
    'video_inspired.plan.json',
    'video_inspired.workflow.json',
    'video_inspired.qa.json',
    'reference_fixed.workflow.json',
    'reference_fixed.qa.json',
    'original.attempt.json',
    'report.json',
    'storyboard-preview.html',
  ]

  it('写出全部 JSON 产物与 HTML，且不包含 reference_fixed.plan.json', async () => {
    const files = (await readdir(outputDir)).sort()
    expect(files).toEqual([...expectedFiles].sort())
    for (const file of files) {
      const info = await stat(path.join(outputDir, file))
      expect(info.size).toBeGreaterThan(50)
    }
    expect(files).not.toContain('reference_fixed.plan.json')
  })

  it('工作流 / QA / 计划 JSON 均通过严格 schema 校验且内容一致', async () => {
    for (const result of report.modes) {
      const workflow = storedWorkflowSchema.parse(await readJson(`${result.mode}.workflow.json`))
      expect(workflow.id).toBe(result.stored.id)
      expect(workflow.payload.nodes.length).toBe(result.stored.payload.nodes.length)
      expect(workflow.payload.edges.length).toBe(result.stored.payload.edges.length)
      expect(workflow.status).toBe('running')

      const qa = qaReportSchema.parse(await readJson(`${result.mode}.qa.json`))
      expect(qa.passed).toBe(true)
      expect(qa.score).toBe(100)
      expect(qa.rules).toHaveLength(5)

      if (result.plan) {
        const plan = shortDramaPlanResultSchema.parse(await readJson(`${result.mode}.plan.json`))
        expect(plan.title).toBe(result.plan.title)
        expect(plan.shotPlan).toHaveLength(result.plan.shotPlan.length)
      }
    }
  })

  it('report.json 汇总四条路径、返工轮次与文件清单', async () => {
    const summary = await readJson('report.json') as {
      package: string
      version: string
      offline: boolean
      modes: Array<Record<string, unknown>>
      rework: {
        passed: boolean
        stoppedReason: string
        reworkAttempts: number
        plannedReruns: string[][]
        attemptFile: string
        repairedAttempt: Record<string, unknown>
        postReworkPlan: Record<string, unknown>
        rounds: Array<Record<string, unknown>>
      }
      files: string[]
    }
    expect(summary.package).toBe('shotgraph')
    expect(summary.version).toBe('0.2.0')
    expect(summary.offline).toBe(true)
    expect(summary.modes).toHaveLength(4)
    expect(summary.modes.map((mode) => mode.mode)).toEqual(['original', 'reference_video', 'video_inspired', 'reference_fixed'])
    expect(summary.modes.map((mode) => mode.nodeCount)).toEqual([11, 5, 10, 4])
    expect(summary.modes.every((mode) => mode.passed === true && mode.score === 100)).toBe(true)
    expect(summary.rework.passed).toBe(true)
    expect(summary.rework.stoppedReason).toBe('passed')
    expect(summary.rework.reworkAttempts).toBe(1)
    expect(summary.rework.rounds).toHaveLength(2)
    expect(summary.rework.rounds[0]).toMatchObject({ round: 0, passed: false, score: 40, errors: 3, reworkTriggered: true })
    expect(summary.rework.rounds[1]).toMatchObject({ round: 1, passed: true, score: 100, errors: 0, reworkTriggered: false })
    expect(summary.rework.plannedReruns).toEqual([['video-shot-5', 'compose-final']])
    expect(summary.rework.attemptFile).toBe('original.attempt.json')
    expect(summary.rework.repairedAttempt).toEqual({
      runId: 'run-original-0001',
      workflowId: 'wf-0001',
      attemptNumber: 1,
      rerunNodes: ['video-shot-5', 'compose-final'],
    })
    expect(summary.rework.postReworkPlan).toMatchObject({ valid: true, reuseCount: 11, rerunCount: 0, rerun: [] })
    expect([...summary.files].sort()).toEqual([...expectedFiles].sort())
  })

  it('storyboard-preview.html 自包含：无外链、无脚本，包含分镜、拓扑与 QA 报告', async () => {
    const html = await readFile(path.join(outputDir, 'storyboard-preview.html'), 'utf8')

    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('<meta charset="utf-8">')
    expect(html).toContain('<style>')
    expect(html).toContain('</html>')

    // Self-contained: the SVG namespace is the only allowed http:// occurrence.
    const withoutXmlns = html.replaceAll('xmlns="http://www.w3.org/2000/svg"', '')
    expect(withoutXmlns).not.toMatch(/https?:\/\//)
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<link')
    expect(html).not.toContain('@import')
    expect(html).not.toMatch(/url\(\s*['"]?https?:/)

    for (const mode of ['original', 'reference_video', 'video_inspired', 'reference_fixed']) {
      expect(html).toContain(`id="mode-${mode}"`)
    }
    // 17 storyboard cards (6 + 4 + 4 + 3) each render an inline SVG placeholder thumb.
    expect(html.match(/<img class="thumb"/g)).toHaveLength(17)
    // One topology SVG per mode + legend.
    expect(html.match(/class="topology-svg"/g)).toHaveLength(4)
    expect(html).toContain('compose-final')

    // QA gate + rework story + role consistency tokens.
    expect(html).toContain('QA PASSED')
    expect(html).toContain('Deterministic QA gate')
    expect(html).toContain('id="rework"')
    expect(html).toContain('Round 0')
    expect(html).toContain('Round 1')
    expect(html).toContain('stopped: passed')
    expect(html).toContain('@图片1林小满')
    expect(html).toContain('@图片2陈学长')
    expect(html).toContain('mock-video-pro')
    expect(html).toContain('mock-image-v1')
  })
})

describe('character reference ordering', () => {
  it('镜头角色顺序颠倒时，materialize 仍让 @图片N 与 image_urls 严格对齐且 QA 通过', () => {
    const now = '2026-01-01T00:00:00.000Z'
    const characters: WorkflowCharacter[] = [
      { id: 'story-character-1', name: '林小满', summary: '黑色长发', status: 'draft', createdAt: now, updatedAt: now },
      { id: 'story-character-2', name: '陈学长', summary: '利落短发', status: 'draft', createdAt: now, updatedAt: now },
    ]
    const shotTemplate = {
      beatType: 'opening' as const,
      scene: '天台',
      action: '两人在雨夜对视',
      promptDraft: '雨夜天台，两人对视，电影感画面，不要字幕和水印。',
      linkedNodeIds: [] as string[],
      status: 'ready' as const,
    }
    const project = {
      projectType: 'short_drama' as const,
      concept: '顺序对齐测试',
      targetDuration: 30,
      aspectRatio: '9:16' as const,
    }
    const graph = materializeAiShortStoryboard({
      project,
      beats: [0, 1, 2, 3].map((index) => ({
        id: `beat-${index + 1}`,
        type: 'custom' as const,
        title: `阶段 ${index + 1}`,
        summary: `阶段 ${index + 1}`,
        sortOrder: index,
      })),
      shots: [
        { ...shotTemplate, id: 'shot-1', title: '陈学长先入画', duration: 8, characterIds: ['story-character-2', 'story-character-1'] },
        { ...shotTemplate, id: 'shot-2', title: '林小满独白', duration: 8, characterIds: ['story-character-1'] },
        { ...shotTemplate, id: 'shot-3', title: '陈学长回应', duration: 8, characterIds: ['story-character-2'] },
        { ...shotTemplate, id: 'shot-4', title: '空镜收尾', duration: 8, characterIds: [] },
      ],
      characters,
    })

    const video1 = graph.nodes.find((node) => node.id === 'video-shot-1')!
    expect(video1.config.image_urls).toEqual(['{{charcard-2.output_url}}', '{{charcard-1.output_url}}'])
    expect(video1.config.prompt).toContain('@图片1陈学长')
    expect(video1.config.prompt).toContain('@图片2林小满')
    expect(video1.config.prompt).not.toContain('@图片1林小满')
    const video2 = graph.nodes.find((node) => node.id === 'video-shot-2')!
    expect(video2.config.image_urls).toEqual(['{{charcard-1.output_url}}'])
    expect(video2.config.prompt).toContain('@图片1林小满')

    const runtime: Record<string, QaNodeRuntime> = {}
    for (const node of graph.nodes) {
      if (node.type === 'image') {
        runtime[node.id] = { status: 'succeeded', outputUrl: `mock://images/${node.id}.svg` }
      } else if (node.type === 'video') {
        runtime[node.id] = { status: 'succeeded', outputUrl: `mock://clips/${node.id}.mp4` }
      } else if (node.type === 'compose') {
        runtime[node.id] = { status: 'succeeded', outputUrl: `mock://exports/${node.id}.mp4` }
      }
    }

    const report = verifyStoryboardWorkflow({
      ...graph,
      title: '顺序对齐测试',
      project,
      characters,
      runtime,
    })
    expect(report.issues).toEqual([])
    expect(report.passed).toBe(true)
    expect(report.score).toBe(100)
  })
})
