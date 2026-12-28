/**
 * Deterministic QA gate: the five hard rules, execution evidence handling, option thresholds,
 * scoring and the QaReport contract.
 */
import { beforeAll, describe, expect, it } from 'vitest'

import {
  QA_RULES,
  ShotgraphError,
  verifyStoryboardWorkflow,
  type QaNodeRuntime,
  type QaReport,
  type QaRuleId,
  type QaWorkflowSnapshot,
  type StoryboardProject,
  type StoryboardShot,
  type WorkflowCreatePayload,
  type WorkflowNode,
} from '../src/index'
import { buildOriginalFixture, errorCode, type OriginalFixture } from './helpers'

let fixture: OriginalFixture

beforeAll(async () => {
  fixture = await buildOriginalFixture()
})

function payloadClone(): WorkflowCreatePayload {
  return structuredClone(fixture.payload)
}

function runtimeClone(): Record<string, QaNodeRuntime> {
  return structuredClone(fixture.runtime)
}

function findNode(payload: WorkflowCreatePayload, nodeId: string): WorkflowNode {
  const node = payload.nodes.find((candidate) => candidate.id === nodeId)
  if (!node) throw new Error(`Missing node ${nodeId}`)
  return node
}

function findShot(payload: WorkflowCreatePayload, shotId: string): StoryboardShot {
  const shot = payload.shots.find((candidate) => candidate.id === shotId)
  if (!shot) throw new Error(`Missing shot ${shotId}`)
  return shot
}

function ruleOf(report: QaReport, ruleId: QaRuleId) {
  const rule = report.rules.find((candidate) => candidate.ruleId === ruleId)
  if (!rule) throw new Error(`Missing rule ${ruleId}`)
  return rule
}

function codesOf(report: QaReport, ruleId: QaRuleId): string[] {
  return ruleOf(report, ruleId).issues.map((issue) => issue.code)
}

const MINIMAL_PROMPT = 'A cinematic single shot of a figure walking through soft studio light.'

function minimalPayload(overrides: Partial<WorkflowCreatePayload> = {}): WorkflowCreatePayload {
  return {
    title: 'Minimal test workflow',
    description: 'One shot, no characters, no compose.',
    project: {
      projectType: 'short_drama',
      workflowMode: 'ai_short_video_inspired',
      concept: 'minimal test',
      targetDuration: 5,
      aspectRatio: '9:16',
    },
    beats: [{ id: 'beat-1', type: 'opening', title: 'Opening', summary: 'One beat.', sortOrder: 0 }],
    shots: [
      {
        id: 'shot-1',
        title: 'Shot 1',
        beatType: 'opening',
        duration: 5,
        scene: 'studio',
        action: 'A figure walks slowly through soft light.',
        promptDraft: MINIMAL_PROMPT,
        characterIds: [],
        linkedNodeIds: ['video-shot-1'],
        status: 'ready',
      },
    ],
    characters: [],
    nodes: [
      {
        id: 'video-shot-1',
        type: 'video',
        title: 'Shot 1',
        config: {
          prompt: MINIMAL_PROMPT,
          model: 'mock-video-standard',
          duration: 5,
          mode: 'image-to-video',
          aspect_ratio: '9:16',
        },
      },
    ],
    edges: [],
    ...overrides,
  }
}

function minimalRuntime(overrides: Record<string, QaNodeRuntime> = {}): Record<string, QaNodeRuntime> {
  return {
    'video-shot-1': { status: 'succeeded', outputUrl: 'mock://clips/video-shot-1.mp4' },
    ...overrides,
  }
}

describe('verifyStoryboardWorkflow — passing workflows', () => {
  it('完整的原创工作流 + 执行结果：五条规则全绿，满分', () => {
    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime: fixture.runtime })

    expect(report.passed).toBe(true)
    expect(report.score).toBe(100)
    expect(report.issues).toEqual([])
    expect(report.rules.map((rule) => rule.ruleId)).toEqual(QA_RULES.map((rule) => rule.ruleId))
    expect(report.rules.map((rule) => rule.title)).toEqual(QA_RULES.map((rule) => rule.title))
    expect(report.rules.every((rule) => rule.passed && !rule.skipped && rule.errors === 0)).toBe(true)
    expect(report.rules.map((rule) => rule.issues)).toEqual([[], [], [], [], []])
    expect(report.stats).toEqual({
      nodes: 11,
      videoNodes: 6,
      imageNodes: 4,
      audioNodes: 0,
      composeNodes: 1,
      errors: 0,
      warnings: 0,
    })
  })

  it('单镜头、无角色、无 compose 的静态工作流可通过', () => {
    const report = verifyStoryboardWorkflow({ ...minimalPayload(), runtime: minimalRuntime() })
    expect(report.passed).toBe(true)
    expect(report.score).toBe(100)
    expect(ruleOf(report, 'compose-graph').errors).toBe(0)
  })

  it('未提供 runtime 时规则 1/2 标记 skipped 并给出 warning，其余规则照常静态校验', () => {
    const report = verifyStoryboardWorkflow(fixture.payload)

    expect(report.passed).toBe(true)
    expect(report.score).toBe(90)
    expect(report.stats.errors).toBe(0)
    expect(report.stats.warnings).toBe(2)
    expect(report.issues.map((issue) => issue.code)).toEqual([
      'execution-evidence-missing',
      'execution-evidence-missing',
    ])
    expect(report.rules.map((rule) => rule.skipped)).toEqual([true, true, false, false, false])
    expect(report.rules.every((rule) => rule.passed)).toBe(true)
    const skippedRule = ruleOf(report, 'video-outputs')
    expect(skippedRule.issues[0]?.severity).toBe('warning')
    expect(skippedRule.issues[0]?.suggestion.length).toBeGreaterThan(0)
  })
})

describe('verifyStoryboardWorkflow — rule 1 video-outputs', () => {
  it('视频节点执行成功但没有 output 时命中 video-output-missing', () => {
    const runtime = runtimeClone()
    runtime['video-shot-3'] = { status: 'succeeded' }

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })

    expect(report.passed).toBe(false)
    expect(report.score).toBe(60)
    expect(report.stats.errors).toBe(2)

    const outputs = ruleOf(report, 'video-outputs')
    expect(outputs.errors).toBe(1)
    expect(outputs.issues[0]).toMatchObject({
      ruleId: 'video-outputs',
      severity: 'error',
      code: 'video-output-missing',
      nodeId: 'video-shot-3',
    })
    expect(outputs.issues[0]?.message).toContain('video-shot-3')
    expect(outputs.issues[0]?.suggestion.length).toBeGreaterThan(0)
    expect(Object.keys(outputs.issues[0]!).sort()).toEqual(['code', 'message', 'nodeId', 'ruleId', 'severity', 'suggestion'])
    // The compose gate also notices that an input is not ready.
    expect(codesOf(report, 'compose-graph')).toContain('compose-input-not-ready')
  })

  it('output 是未解析的 {{...}} 占位符时判定无效', () => {
    const runtime = runtimeClone()
    runtime['video-shot-2'] = { status: 'succeeded', outputUrl: '{{video-shot-2.output_url}}' }

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'video-outputs')).toEqual(['video-output-invalid'])
    expect(ruleOf(report, 'video-outputs').issues[0]?.nodeId).toBe('video-shot-2')
    expect(ruleOf(report, 'video-outputs').issues[0]?.message).toContain('{{video-shot-2.output_url}}')
  })

  it('支持 outputs.output_url / video_url 字段，并尊重自定义 validateOutputUrl', () => {
    const runtime = runtimeClone()
    runtime['video-shot-1'] = { status: 'succeeded', outputs: { output_url: 'https://cdn.example.com/v1.mp4' } }
    const acceptAll = () => true
    expect(verifyStoryboardWorkflow({ ...fixture.payload, runtime }, { validateOutputUrl: acceptAll }).passed).toBe(true)

    const strict = verifyStoryboardWorkflow({ ...fixture.payload, runtime }, {
      validateOutputUrl: (url) => url.startsWith('mock://'),
    })
    expect(strict.passed).toBe(false)
    expect(ruleOf(strict, 'video-outputs').issues).toHaveLength(1)
    expect(ruleOf(strict, 'video-outputs').issues[0]).toMatchObject({
      code: 'video-output-invalid',
      nodeId: 'video-shot-1',
    })
  })

  it('runtime 为空对象时所有可执行节点缺失，分数钳制到 0', () => {
    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime: {} })

    expect(report.passed).toBe(false)
    expect(report.score).toBe(0)
    expect(ruleOf(report, 'video-outputs').errors).toBe(6)
    expect(ruleOf(report, 'execution-status').errors).toBe(11)
    expect(ruleOf(report, 'compose-graph').errors).toBe(7)
    expect(codesOf(report, 'video-outputs').every((code) => code === 'video-output-missing')).toBe(true)
    expect(codesOf(report, 'execution-status').every((code) => code === 'runtime-status-missing')).toBe(true)
    expect(ruleOf(report, 'compose-graph').issues.filter((issue) => issue.code === 'compose-output-missing')).toHaveLength(1)
  })

  it('没有任何视频节点的工作流直接失败', () => {
    const payload = minimalPayload({ nodes: [], edges: [], shots: [] })
    const report = verifyStoryboardWorkflow({ ...payload, runtime: {} })

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'video-outputs')).toContain('video-node-missing')
  })
})

describe('verifyStoryboardWorkflow — rule 2 execution-status', () => {
  it('runtime 节点状态为 failed 时报告错误并带上原始错误信息', () => {
    const runtime = runtimeClone()
    runtime['video-shot-4'] = { status: 'failed', outputUrl: 'mock://clips/v4.mp4', error: 'provider timeout' }

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })

    expect(report.passed).toBe(false)
    const statusRule = ruleOf(report, 'execution-status')
    expect(statusRule.errors).toBe(1)
    expect(statusRule.issues[0]).toMatchObject({
      ruleId: 'execution-status',
      severity: 'error',
      code: 'runtime-status-failed',
      nodeId: 'video-shot-4',
    })
    expect(statusRule.issues[0]?.message).toContain('provider timeout')
    // Rule 1 still passes for that node because an output exists; compose refuses the failed input.
    expect(ruleOf(report, 'video-outputs').errors).toBe(0)
    expect(codesOf(report, 'compose-graph')).toEqual(['compose-input-not-ready'])
  })

  it('runtime 记录缺少 status 视为未成功（unknown）', () => {
    const runtime = runtimeClone()
    runtime['charcard-1'] = { outputUrl: 'mock://images/charcard-1.svg' }

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })

    expect(report.passed).toBe(false)
    expect(ruleOf(report, 'execution-status').issues[0]).toMatchObject({
      code: 'runtime-status-failed',
      nodeId: 'charcard-1',
    })
    expect(ruleOf(report, 'execution-status').issues[0]?.message).toContain('unknown')
  })

  it('pending 任务与指向未知节点的任务都会被拦下', () => {
    const report = verifyStoryboardWorkflow({
      ...fixture.payload,
      runtime: fixture.runtime,
      tasks: [
        { id: 'task-1', nodeId: 'video-shot-1', status: 'succeeded' },
        { id: 'task-2', nodeId: 'video-shot-2', status: 'pending' },
        { id: 'task-3', nodeId: 'ghost-node', status: 'succeeded' },
      ],
    })

    expect(report.passed).toBe(false)
    const statusRule = ruleOf(report, 'execution-status')
    expect(statusRule.errors).toBe(2)
    expect(statusRule.issues.map((issue) => issue.code)).toEqual(['task-not-succeeded', 'task-unknown-node'])
    expect(statusRule.issues[0]).toMatchObject({ nodeId: 'video-shot-2', severity: 'error' })
    expect(statusRule.issues[0]?.message).toContain('pending')
    expect(statusRule.issues[1]?.nodeId).toBe('ghost-node')
  })

  it('runtime 出现未知节点 ID 只记 warning，不阻断通过', () => {
    const runtime: Record<string, QaNodeRuntime> = {
      ...runtimeClone(),
      'ghost-node': { status: 'succeeded', outputUrl: 'mock://clips/ghost.mp4' },
    }

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })

    expect(report.passed).toBe(true)
    expect(report.score).toBe(95)
    expect(ruleOf(report, 'execution-status').issues).toEqual([
      expect.objectContaining({ code: 'runtime-unknown-node', severity: 'warning', nodeId: 'ghost-node' }),
    ])
  })
})

describe('verifyStoryboardWorkflow — rule 3 shot-parameters', () => {
  it('画幅：缺失 / 非法 / 与项目不一致分别命中对应错误', () => {
    const missing = minimalPayload()
    delete missing.nodes[0]!.config.aspect_ratio
    const missingReport = verifyStoryboardWorkflow({ ...missing, runtime: minimalRuntime() })
    expect(codesOf(missingReport, 'shot-parameters')).toEqual(['video-aspect-ratio-missing'])
    expect(missingReport.score).toBe(80)

    const invalid = minimalPayload()
    invalid.nodes[0]!.config.aspect_ratio = '5:4'
    const invalidReport = verifyStoryboardWorkflow({ ...invalid, runtime: minimalRuntime() })
    expect(codesOf(invalidReport, 'shot-parameters')).toEqual(['video-aspect-ratio-invalid'])

    const mismatch = minimalPayload()
    mismatch.nodes[0]!.config.aspect_ratio = '16:9'
    const mismatchReport = verifyStoryboardWorkflow({ ...mismatch, runtime: minimalRuntime() })
    expect(codesOf(mismatchReport, 'shot-parameters')).toEqual(['video-aspect-ratio-mismatch'])
    expect(ruleOf(mismatchReport, 'shot-parameters').issues[0]?.nodeId).toBe('video-shot-1')
  })

  it('项目画幅不在允许集合时报告 project-aspect-ratio-invalid', () => {
    const payload = minimalPayload()
    ;(payload.project as { aspectRatio: string }).aspectRatio = '5:4'
    payload.nodes[0]!.config.aspect_ratio = '5:4'

    const report = verifyStoryboardWorkflow({ ...payload, runtime: minimalRuntime() })

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'shot-parameters')).toEqual(expect.arrayContaining(['project-aspect-ratio-invalid', 'video-aspect-ratio-invalid']))
    expect(ruleOf(report, 'shot-parameters').issues.find((issue) => issue.code === 'project-aspect-ratio-invalid')?.nodeId).toBeUndefined()
  })

  it('时长：缺失 / 超出范围 / 镜头与节点不一致 / 计划外时长', () => {
    const missing = minimalPayload()
    delete missing.nodes[0]!.config.duration
    expect(codesOf(verifyStoryboardWorkflow({ ...missing, runtime: minimalRuntime() }), 'shot-parameters')).toEqual(['video-duration-missing'])

    const tooLong = minimalPayload()
    tooLong.nodes[0]!.config.duration = 20
    const tooLongReport = verifyStoryboardWorkflow({ ...tooLong, runtime: minimalRuntime() })
    expect(codesOf(tooLongReport, 'shot-parameters')).toEqual([
      'video-duration-out-of-range',
      'shot-node-duration-mismatch',
    ])

    const payload = payloadClone()
    const runtime = runtimeClone()
    findNode(payload, 'video-shot-2').config.duration = 42
    const report = verifyStoryboardWorkflow({ ...payload, runtime })
    expect(codesOf(report, 'shot-parameters')).toEqual([
      'video-duration-out-of-range',
      'shot-node-duration-mismatch',
    ])
    expect(ruleOf(report, 'shot-parameters').issues[1]).toMatchObject({ shotId: 'shot-2', nodeId: 'video-shot-2' })
  })

  it('60 秒 / 6 镜头的原创方案每镜必须是 10 秒', () => {
    const payload = payloadClone()
    findShot(payload, 'shot-1').duration = 7
    findNode(payload, 'video-shot-1').config.duration = 7

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'shot-parameters')).toEqual(['shot-duration-unexpected'])
    expect(report.issues[0]).toMatchObject({ shotId: 'shot-1', nodeId: 'video-shot-1', ruleId: 'shot-parameters' })
    expect(report.score).toBe(80)
  })

  it('prompt 空、过短、过长与图片节点空 prompt', () => {
    const empty = minimalPayload()
    empty.nodes[0]!.config.prompt = '   '
    const emptyReport = verifyStoryboardWorkflow({ ...empty, runtime: minimalRuntime() })
    expect(codesOf(emptyReport, 'shot-parameters')).toEqual(['prompt-empty'])
    expect(ruleOf(emptyReport, 'shot-parameters').issues[0]?.nodeId).toBe('video-shot-1')

    const short = minimalPayload()
    short.nodes[0]!.config.prompt = 'too short'
    expect(codesOf(verifyStoryboardWorkflow({ ...short, runtime: minimalRuntime() }), 'shot-parameters')).toEqual(['prompt-too-short'])

    const long = minimalPayload()
    long.nodes[0]!.config.prompt = 'x'.repeat(40)
    const longReport = verifyStoryboardWorkflow({ ...long, runtime: minimalRuntime() }, { maxPromptLength: 20 })
    expect(codesOf(longReport, 'shot-parameters')).toEqual(['prompt-too-long'])

    const withImage = minimalPayload({
      nodes: [
        {
          id: 'image-x',
          type: 'image',
          config: { prompt: '' },
        },
        ...minimalPayload().nodes,
      ],
    })
    const imageReport = verifyStoryboardWorkflow({
      ...withImage,
      runtime: minimalRuntime({ 'image-x': { status: 'succeeded', outputUrl: 'mock://images/x.svg' } }),
    })
    expect(codesOf(imageReport, 'shot-parameters')).toEqual(['prompt-empty'])
    expect(ruleOf(imageReport, 'shot-parameters').issues[0]?.nodeId).toBe('image-x')
  })

  it('audio 节点缺少 TTS script 时报错', () => {
    const payload = minimalPayload({
      nodes: [
        ...minimalPayload().nodes,
        { id: 'audio-x', type: 'audio', config: { text_to_speech: true, script: '   ' } },
      ],
    })
    const report = verifyStoryboardWorkflow({
      ...payload,
      runtime: minimalRuntime({ 'audio-x': { status: 'succeeded', outputUrl: 'mock://audio/x.mp3' } }),
    })

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'shot-parameters')).toEqual(['audio-script-empty'])
    expect(ruleOf(report, 'shot-parameters').issues[0]?.nodeId).toBe('audio-x')
  })

  it('缺少 project 时只记 warning，其余静态规则照常判定', () => {
    const payload = minimalPayload()
    delete (payload as Partial<WorkflowCreatePayload>).project

    const report = verifyStoryboardWorkflow({ ...payload, runtime: minimalRuntime() })

    expect(report.passed).toBe(true)
    expect(report.score).toBe(95)
    expect(codesOf(report, 'shot-parameters')).toEqual(['project-missing'])
  })

  it('自定义阈值被尊重（minPromptLength / maxShotDurationSeconds）', () => {
    const payload = minimalPayload()
    const report = verifyStoryboardWorkflow(
      { ...payload, runtime: minimalRuntime() },
      { minPromptLength: MINIMAL_PROMPT.length + 1, maxShotDurationSeconds: 3, minShotDurationSeconds: 6 },
    )

    expect(report.passed).toBe(false)
    const codes = codesOf(report, 'shot-parameters')
    expect(codes).toContain('prompt-too-short')
    expect(codes).toContain('video-duration-out-of-range')
    expect(codes).toContain('shot-duration-out-of-range')
  })
})

describe('verifyStoryboardWorkflow — rule 4 character-references', () => {
  it('prompt 缺少已绑定角色的 @图片N 注入时报 character-reference-missing', () => {
    const payload = payloadClone()
    const node = findNode(payload, 'video-shot-1')
    node.config.prompt = node.config.prompt!.replace('@图片1林小满', '林小满')

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    const rule = ruleOf(report, 'character-references')
    expect(rule.errors).toBe(1)
    expect(rule.issues[0]).toMatchObject({
      code: 'character-reference-missing',
      nodeId: 'video-shot-1',
    })
    expect(rule.issues[0]?.suggestion).toContain('@图片1林小满')
    expect(report.score).toBe(80)
  })

  it('把角色 token 指向未绑定该镜头的角色：同时命中 unbound（串脸）与 missing', () => {
    const payload = payloadClone()
    const node = findNode(payload, 'video-shot-1')
    node.config.prompt = node.config.prompt!.replace('@图片1林小满', '@图片1陈学长')

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    const rule = ruleOf(report, 'character-references')
    expect(rule.issues.map((issue) => issue.code).sort()).toEqual([
      'character-reference-missing',
      'character-reference-unbound',
    ])
    expect(rule.issues.every((issue) => issue.nodeId === 'video-shot-1')).toBe(true)
    expect(rule.issues.every((issue) => issue.severity === 'error')).toBe(true)
  })

  it('悬空索引 @图片9 与未知角色 token 都会被拦下', () => {
    const danglingPayload = payloadClone()
    const danglingNode = findNode(danglingPayload, 'video-shot-1')
    danglingNode.config.prompt += ' @图片9老板娘 收尾。'
    const danglingReport = verifyStoryboardWorkflow({ ...danglingPayload, runtime: runtimeClone() })
    expect(codesOf(danglingReport, 'character-references')).toContain('character-reference-dangling')
    expect(danglingReport.passed).toBe(false)

    const unknownPayload = payloadClone()
    const unknownNode = findNode(unknownPayload, 'video-shot-1')
    unknownNode.config.prompt += ' @图片1路人甲 路过。'
    const unknownReport = verifyStoryboardWorkflow({ ...unknownPayload, runtime: runtimeClone() })
    const codes = codesOf(unknownReport, 'character-references')
    expect(codes).toContain('character-reference-unknown')
    expect(codes).toContain('character-reference-index-conflict')
    expect(unknownReport.passed).toBe(false)
  })

  it('image-reference 节点的 @图片N 顺序必须与注入的角色卡顺序一致', () => {
    const payload = payloadClone()
    const node = findNode(payload, 'video-shot-2')
    node.config.prompt = node.config.prompt!
      .replace('@图片1陈学长', '@图片2陈学长')
      .replace('@图片2老板娘', '@图片1老板娘')

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    const rule = ruleOf(report, 'character-references')
    expect(rule.issues.filter((issue) => issue.code === 'character-reference-order')).toHaveLength(2)
    expect(rule.issues.filter((issue) => issue.code === 'character-reference-missing')).toHaveLength(2)
    expect(rule.issues.every((issue) => issue.nodeId === 'video-shot-2')).toBe(true)
    expect(rule.issues[0]?.severity).toBe('error')
  })

  it('声明了却从未被引用或绑定的角色记 orphan warning；镜头绑定未知角色 ID 记 error', () => {
    const payload = payloadClone()
    payload.characters.push({
      id: 'story-character-9',
      name: '路人甲',
      status: 'draft',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    findShot(payload, 'shot-1').characterIds.push('ghost-char')

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    const rule = ruleOf(report, 'character-references')
    expect(rule.errors).toBe(1)
    expect(rule.warnings).toBe(1)
    expect(rule.issues.find((issue) => issue.code === 'character-binding-unknown')).toMatchObject({
      severity: 'error',
      nodeId: 'video-shot-1',
      shotId: 'shot-1',
    })
    expect(rule.issues.find((issue) => issue.code === 'character-orphan')).toMatchObject({
      severity: 'warning',
    })
    expect(rule.issues.find((issue) => issue.code === 'character-orphan')?.message).toContain('路人甲')
    expect(report.score).toBe(75)
  })

  it('超出角色参考预算时警告，并发现角色图数量不足与缺失注入', () => {
    const payload = payloadClone()
    findShot(payload, 'shot-1').characterIds = [
      'story-character-1',
      'story-character-2',
      'story-character-3',
    ]

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    const rule = ruleOf(report, 'character-references')
    expect(rule.warnings).toBe(1)
    expect(rule.issues.find((issue) => issue.code === 'character-budget-exceeded')?.severity).toBe('warning')
    expect(rule.issues.find((issue) => issue.code === 'character-image-missing')?.severity).toBe('error')
    expect(rule.issues.find((issue) => issue.code === 'character-reference-missing')?.severity).toBe('error')
    expect(rule.errors).toBe(2)
  })

  it('未改写的裸 @角色名 只记 warning，不阻断通过', () => {
    const payload = payloadClone()
    const node = findNode(payload, 'video-shot-1')
    node.config.prompt += ' 补充：@林小满 回头看向镜头。'

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(true)
    expect(report.score).toBe(95)
    const rule = ruleOf(report, 'character-references')
    expect(rule.errors).toBe(0)
    expect(rule.issues).toEqual([
      expect.objectContaining({ code: 'character-reference-unrewritten', severity: 'warning', nodeId: 'video-shot-1' }),
    ])
  })
})

describe('verifyStoryboardWorkflow — rule 4 unresolved reference placeholders', () => {
  it('image_urls 指向不存在的节点时报 character-reference-unresolved（即使 runtime 全绿）', () => {
    const payload = payloadClone()
    const node = findNode(payload, 'video-shot-1')
    node.config.image_urls = ['{{charcard-999.output_url}}']

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    const rule = ruleOf(report, 'character-references')
    const unresolved = rule.issues.filter((issue) => issue.code === 'character-reference-unresolved')
    expect(unresolved).toHaveLength(1)
    expect(unresolved[0]).toMatchObject({
      severity: 'error',
      nodeId: 'video-shot-1',
      ruleId: 'character-references',
    })
    expect(unresolved[0]?.message).toContain('{{charcard-999.output_url}}')
    expect(unresolved[0]?.message).toContain('charcard-999')
    expect(unresolved[0]?.suggestion.length).toBeGreaterThan(0)
  })

  it('image_url 主视觉引用指向不存在的节点同样被拦下', () => {
    const payload = payloadClone()
    const node = findNode(payload, 'video-shot-2')
    node.config.image_url = '{{ai-short-primary-image-missing.output_url}}'

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'character-references')).toEqual(['character-reference-unresolved'])
    expect(ruleOf(report, 'character-references').issues[0]?.nodeId).toBe('video-shot-2')
  })

  it('上游角色卡运行时失败：视频节点报 unresolved，同时 execution-status 报 runtime-status-failed', () => {
    const runtime = runtimeClone()
    runtime['charcard-1'] = { status: 'failed', error: 'image 503' }

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })

    expect(report.passed).toBe(false)
    const unresolved = report.issues.filter((issue) => issue.code === 'character-reference-unresolved')
    // video-shot-1 与任何引用 charcard-1 的镜头都拿到 unresolved，且指向视频节点。
    expect(unresolved.length).toBeGreaterThanOrEqual(1)
    expect(unresolved.every((issue) => issue.nodeId?.startsWith('video-shot-'))).toBe(true)
    expect(unresolved.some((issue) => issue.nodeId === 'video-shot-1')).toBe(true)
    expect(unresolved[0]?.message).toContain('charcard-1')
    expect(codesOf(report, 'execution-status')).toContain('runtime-status-failed')
  })

  it('同一占位符重复出现只报一次', () => {
    const payload = payloadClone()
    const node = findNode(payload, 'video-shot-1')
    node.config.image_urls = ['{{charcard-999.output_url}}', '{{charcard-999.output_url}}']

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(codesOf(report, 'character-references').filter((code) => code === 'character-reference-unresolved')).toHaveLength(1)
  })

  it('正常规划阶段（未提供 runtime）的合法占位符不误判', () => {
    const report = verifyStoryboardWorkflow(fixture.payload)

    expect(report.passed).toBe(true)
    expect(report.score).toBe(90)
    expect(report.issues.map((issue) => issue.code)).toEqual([
      'execution-evidence-missing',
      'execution-evidence-missing',
    ])
    expect(codesOf(report, 'character-references')).toEqual([])
  })

  it('普通 URL（mock/https/data）不受影响', () => {
    const payload = minimalPayload()
    payload.nodes[0]!.config.image_url = 'https://cdn.example.com/primary.png'
    payload.nodes[0]!.config.image_urls = ['data:image/svg+xml,one', 'mock://images/x.svg']

    const report = verifyStoryboardWorkflow({ ...payload, runtime: minimalRuntime() })

    expect(report.passed).toBe(true)
    expect(report.score).toBe(100)
  })

  it('引用自身节点等合法 {{nodeId}} 在 runtime 成功时通过', () => {
    const payload = minimalPayload()
    payload.nodes[0]!.config.image_url = '{{image-source.output_url}}'
    payload.nodes.push({ id: 'image-source', type: 'image', config: { prompt: MINIMAL_PROMPT } })
    const runtime = minimalRuntime({ 'image-source': { status: 'succeeded', outputUrl: 'mock://images/source.svg' } })

    const report = verifyStoryboardWorkflow({ ...payload, runtime })

    expect(report.passed).toBe(true)
    expect(codesOf(report, 'character-references')).toEqual([])
  })

  it('静态模式下未知节点引用仍然报错（不需要 runtime 即可发现）', () => {
    const payload = payloadClone()
    findNode(payload, 'video-shot-1').config.image_urls = ['{{charcard-999.output_url}}']

    const report = verifyStoryboardWorkflow(payload)

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'character-references')).toEqual(['character-reference-unresolved'])
  })
})

describe('verifyStoryboardWorkflow — rule 5 compose-graph', () => {
  it('多个视频节点缺少 compose 节点时失败', () => {
    const payload = payloadClone()
    payload.nodes = payload.nodes.filter((node) => node.type !== 'compose')
    payload.edges = payload.edges.filter((edge) => edge.targetNodeId !== 'compose-final')

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    expect(codesOf(report, 'compose-graph')).toContain('compose-missing')
    expect(ruleOf(report, 'compose-graph').issues.find((issue) => issue.code === 'compose-missing')?.severity).toBe('error')
  })

  it('存在多个 compose 节点时报告 compose-duplicate', () => {
    const payload = payloadClone()
    const compose = findNode(payload, 'compose-final')
    payload.nodes.push({ ...structuredClone(compose), id: 'compose-final-2' })

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(codesOf(report, 'compose-graph')).toContain('compose-duplicate')
    expect(report.passed).toBe(false)
  })

  it('inputNodeIds 顺序与镜头顺序不一致时报告 compose-input-order', () => {
    const payload = payloadClone()
    const compose = findNode(payload, 'compose-final')
    compose.config.inputNodeIds = [...(compose.config.inputNodeIds ?? [])].reverse()

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })

    expect(report.passed).toBe(false)
    expect(ruleOf(report, 'compose-graph').errors).toBe(1)
    expect(codesOf(report, 'compose-graph')).toEqual(['compose-input-order'])
    expect(report.score).toBe(80)
  })

  it('缺少某条入边报告 compose-edge-missing；入边顺序错乱报告 compose-edge-order', () => {
    const missing = payloadClone()
    missing.edges = missing.edges.filter((edge) => !(edge.sourceNodeId === 'video-shot-3' && edge.targetNodeId === 'compose-final'))
    const missingReport = verifyStoryboardWorkflow({ ...missing, runtime: runtimeClone() })
    expect(missingReport.passed).toBe(false)
    expect(codesOf(missingReport, 'compose-graph')).toEqual(['compose-edge-missing'])

    const swapped = payloadClone()
    const composeEdges = swapped.edges.filter((edge) => edge.targetNodeId === 'compose-final')
    const rest = swapped.edges.filter((edge) => edge.targetNodeId !== 'compose-final')
    swapped.edges = [...rest, composeEdges[1]!, composeEdges[0]!, ...composeEdges.slice(2)]
    const swappedReport = verifyStoryboardWorkflow({ ...swapped, runtime: runtimeClone() })
    expect(swappedReport.passed).toBe(false)
    expect(codesOf(swappedReport, 'compose-graph')).toEqual(['compose-edge-order'])
  })

  it('compose 自身没有成功产物时报 compose-output-missing', () => {
    const runtime = runtimeClone()
    runtime['compose-final'] = { status: 'succeeded' }
    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })
    expect(report.passed).toBe(false)
    expect(codesOf(report, 'compose-graph')).toEqual(['compose-output-missing'])
    expect(ruleOf(report, 'compose-graph').issues[0]?.nodeId).toBe('compose-final')
    expect(report.score).toBe(80)

    const failedRuntime = runtimeClone()
    failedRuntime['compose-final'] = { status: 'failed', outputUrl: 'mock://exports/final.mp4' }
    const failedReport = verifyStoryboardWorkflow({ ...fixture.payload, runtime: failedRuntime })
    expect(failedReport.passed).toBe(false)
    expect(codesOf(failedReport, 'compose-graph')).toEqual(['compose-output-missing'])
    expect(codesOf(failedReport, 'execution-status')).toEqual(['runtime-status-failed'])
    expect(failedReport.score).toBe(60)
  })

  it('单视频节点默认不要求 compose；requireCompose=true 时强制要求', () => {
    const payload = minimalPayload()
    expect(verifyStoryboardWorkflow({ ...payload, runtime: minimalRuntime() }).passed).toBe(true)

    const report = verifyStoryboardWorkflow({ ...payload, runtime: minimalRuntime() }, { requireCompose: true })
    expect(report.passed).toBe(false)
    expect(codesOf(report, 'compose-graph')).toEqual(['compose-missing'])
  })

  it('compose 输入来自未达标节点时报告 compose-input-not-ready', () => {
    const runtime = runtimeClone()
    runtime['video-shot-6'] = { status: 'failed', error: 'last shot broke' }

    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime })

    expect(report.passed).toBe(false)
    const composeRule = ruleOf(report, 'compose-graph')
    expect(composeRule.issues).toEqual([
      expect.objectContaining({ code: 'compose-input-not-ready', nodeId: 'video-shot-6', severity: 'error' }),
    ])
    expect(codesOf(report, 'execution-status')).toContain('runtime-status-failed')
  })
})

describe('verifyStoryboardWorkflow — scoring, options and guard rails', () => {
  it('自定义 errorPenalty / warningPenalty 参与评分', () => {
    const payload = minimalPayload()
    payload.nodes[0]!.config.prompt = ''
    delete (payload as Partial<WorkflowCreatePayload>).project

    const report = verifyStoryboardWorkflow({ ...payload, runtime: minimalRuntime() }, {
      errorPenalty: 30,
      warningPenalty: 10,
    })

    expect(report.passed).toBe(false)
    expect(report.stats.errors).toBe(1)
    expect(report.stats.warnings).toBe(1)
    expect(report.score).toBe(60)
    expect(report.rules.find((rule) => rule.ruleId === 'shot-parameters')?.passed).toBe(false)
  })

  it('passed 只由 error 决定：warning 不阻断通过', () => {
    const payload = minimalPayload()
    delete (payload as Partial<WorkflowCreatePayload>).project
    const report = verifyStoryboardWorkflow({ ...payload, runtime: minimalRuntime() })
    expect(report.stats.warnings).toBe(1)
    expect(report.stats.errors).toBe(0)
    expect(report.passed).toBe(true)
    expect(report.rules.every((rule) => rule.passed)).toBe(true)
  })

  it('报告返回结构化规则汇总：error 与 warning 分别计数', () => {
    const payload = payloadClone()
    payload.characters.push({
      id: 'story-character-9',
      name: '路人甲',
      status: 'draft',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    findNode(payload, 'video-shot-1').config.prompt = ''

    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeClone() })
    const rule = ruleOf(report, 'character-references')

    expect(rule.errors).toBeGreaterThanOrEqual(1)
    expect(rule.warnings).toBeGreaterThanOrEqual(1)
    expect(rule.errors + rule.warnings).toBe(rule.issues.length)
    expect(report.stats.errors).toBe(report.issues.filter((issue) => issue.severity === 'error').length)
    expect(report.stats.warnings).toBe(report.issues.filter((issue) => issue.severity === 'warning').length)
    expect(report.passed).toBe(report.stats.errors === 0)
  })

  it('非法快照输入抛出 INVALID_QA_TARGET', () => {
    let caught: unknown
    try {
      verifyStoryboardWorkflow({ nodes: undefined } as unknown as QaWorkflowSnapshot)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ShotgraphError)
    expect(errorCode(caught)).toBe('INVALID_QA_TARGET')
  })

  it('project 类型标注正确且 verify 接受纯 WorkflowCreatePayload 快照', () => {
    const project: StoryboardProject = minimalPayload().project
    expect(project.aspectRatio).toBe('9:16')
    const report = verifyStoryboardWorkflow(minimalPayload())
    expect(report.passed).toBe(true)
    expect(report.score).toBe(90)
  })
})
