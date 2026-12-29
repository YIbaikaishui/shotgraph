/**
 * Deterministic rerun planner (src/qa/rerun-plan.ts): fingerprints, selective reuse, upstream
 * propagation, artifact swaps, input order changes, invalid references, cycles and the CLI.
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  materializeAiShortStoryboard,
  nodeFingerprint,
  planWorkflowRerun,
  verifyStoryboardWorkflow,
  type QaAttempt,
  type QaNodeRuntime,
  type QaPlanWorkflowPayload,
  type QaReport,
  type QaRerunPlan,
  type WorkflowCreatePayload,
  type WorkflowEdge,
  type WorkflowNode,
} from '../src/index'
import {
  carryForwardAttempt,
  recordNodeRetries,
  recordNodeRetry,
  resolveRecordedInputs,
} from '../src/qa'
import { createMockPorts } from '../src/testing'
import { buildOriginalFixture, type OriginalFixture } from './helpers'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')

let fixture: OriginalFixture

beforeAll(async () => {
  fixture = await buildOriginalFixture()
})

function payloadClone(): WorkflowCreatePayload {
  return structuredClone(fixture.payload)
}

function nodeOf(payload: QaPlanWorkflowPayload, id: string): WorkflowNode {
  const node = payload.nodes.find((candidate) => candidate.id === id)
  if (!node) throw new Error(`Missing node ${id}`)
  return node
}

/** A recorded attempt claiming every executable node succeeded with a fresh artifact and a
 *  fingerprint computed from the CURRENT payload. This is what a host would hand the planner. */
function fullSuccessAttempt(payload: QaPlanWorkflowPayload, overrides: {
  nodes?: Record<string, Partial<QaAttempt['nodes'][string]>>,
  workflowId?: string,
  runId?: string,
} = {}): QaAttempt {
  const nodes: QaAttempt['nodes'] = {}
  for (const node of payload.nodes) {
    if (node.type === 'text') continue
    nodes[node.id] = {
      status: 'succeeded',
      outputUrl: `mock://artifacts/${node.id}/v1`,
      fingerprint: nodeFingerprint(payload, node.id),
      ...(overrides.nodes?.[node.id] ?? {}),
    }
  }
  return {
    runId: overrides.runId ?? 'run-1',
    workflowId: overrides.workflowId ?? fixture.workflowId,
    nodes,
  }
}

function nodePlan(plan: QaRerunPlan, nodeId: string) {
  const entry = plan.nodes.find((node) => node.nodeId === nodeId)
  if (!entry) throw new Error(`Plan has no node ${nodeId}`)
  return entry
}

const VIDEO_IDS = ['video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4', 'video-shot-5', 'video-shot-6']
const IMAGE_IDS = ['charcard-1', 'charcard-2', 'charcard-3', 'ai-short-primary-image']

function reportAfterEditing(payload: QaPlanWorkflowPayload, runtime: Record<string, QaNodeRuntime> = {}): QaReport {
  return verifyStoryboardWorkflow({ ...payload, runtime })
}

describe('nodeFingerprint', () => {
  it('deterministic: same payload and attempt number yield a stable sha256, independent of key order', () => {
    const a = nodeFingerprint(fixture.payload, 'video-shot-3')
    const reordered = payloadClone()
    const config = nodeOf(reordered, 'video-shot-3').config as unknown as Record<string, unknown>
    const reversed = Object.fromEntries(Object.entries(config).reverse())
    ;(reordered.nodes.find((candidate) => candidate.id === 'video-shot-3')!).config = reversed
    expect(nodeFingerprint(reordered, 'video-shot-3')).toBe(a)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when execution-relevant config changes, but not for titles/positions', () => {
    const base = nodeFingerprint(fixture.payload, 'video-shot-2')
    const cosmetic = payloadClone()
    nodeOf(cosmetic, 'video-shot-2').title = 'Renamed'
    nodeOf(cosmetic, 'video-shot-2').position = { x: 1, y: 2 }
    expect(nodeFingerprint(cosmetic, 'video-shot-2')).toBe(base)

    for (const [field, value] of [
      ['prompt', 'A completely different prompt for the same shot.'],
      ['model', 'mock-video-pro'],
      ['duration', 15],
      ['resolution', '1080p'],
      ['quality', 'high'],
      ['providerFallbackPolicy', 'allow-cheaper-fallback'],
      ['mode', 'video-edit'],
      ['aspect_ratio', '16:9'],
      ['sourceVideoUrl', 'mock://sources/other.mp4'],
      ['image_url', 'mock://references/other.png'],
      ['image_urls', ['mock://references/a.png', 'mock://references/b.png']],
    ] as const) {
      const changed = payloadClone()
      ;(nodeOf(changed, 'video-shot-2').config as Record<string, unknown>)[field] = value
      expect(nodeFingerprint(changed, 'video-shot-2'), field).not.toBe(base)
    }
  })

  it('changes with attempt number and with upstream config (recursive through edges)', () => {
    const base = nodeFingerprint(fixture.payload, 'video-shot-2')
    expect(nodeFingerprint(fixture.payload, 'video-shot-2', 2)).not.toBe(base)
    const upstreamEdited = payloadClone()
    nodeOf(upstreamEdited, 'charcard-2').config.prompt = 'Another character card prompt entirely.'
    expect(nodeFingerprint(upstreamEdited, 'video-shot-2')).not.toBe(base)
    // An unrelated sibling shot does not affect this node's fingerprint.
    const siblingEdited = payloadClone()
    nodeOf(siblingEdited, 'video-shot-1').config.prompt = 'Shot one only.'
    expect(nodeFingerprint(siblingEdited, 'video-shot-2')).toBe(base)
  })

  it('changes when compose input order changes', () => {
    const swapped = swapComposeInputs(payloadClone(), 0, 1)
    expect(nodeFingerprint(swapped, 'compose-final')).not.toBe(nodeFingerprint(fixture.payload, 'compose-final'))
  })

  it('rejects unknown nodes and invalid attempt numbers with typed errors', () => {
    expect(() => nodeFingerprint(fixture.payload, 'no-such-node')).toThrowError(/does not exist/)
    expect(() => nodeFingerprint(fixture.payload, 'video-shot-1', 0)).toThrowError(/positive integer/)
    expect(() => nodeFingerprint({} as QaPlanWorkflowPayload, 'video-shot-1')).toThrowError(/nodes and edges/)
  })

  it('text nodes are never scheduled even if a record exists', () => {
    const payload = payloadClone()
    payload.nodes.push({ id: 'caption-note', type: 'text', config: { prompt: 'a static caption' } })
    const attempt = fullSuccessAttempt(payload)
    attempt.nodes['caption-note'] = { status: 'succeeded', outputUrl: 'mock://texts/note', fingerprint: nodeFingerprint(payload, 'caption-note') }
    const plan = planWorkflowRerun(payload, attempt)
    expect(plan.skipped).toEqual(['caption-note'])
    expect(plan.rerun).toEqual([])
    expect(plan.reuse).toEqual([...IMAGE_IDS, ...VIDEO_IDS, 'compose-final'])
    expect(plan.counts.skipped).toBe(1)
  })
})

function swapComposeInputs(payload: WorkflowCreatePayload, a: number, b: number): WorkflowCreatePayload {
  const compose = nodeOf(payload, 'compose-final')
  const inputs = [...(compose.config.inputNodeIds ?? [])]
  ;[inputs[a], inputs[b]] = [inputs[b]!, inputs[a]!]
  compose.config.inputNodeIds = inputs
  const edges = payload.edges.map((edge) => ({ ...edge }))
  const incoming = edges.map((edge, index) => ({ edge, index })).filter(({ edge }) => edge.targetNodeId === 'compose-final')
  const sources = incoming.map(({ edge }) => edge.sourceNodeId)
  ;[sources[a], sources[b]] = [sources[b]!, sources[a]!]
  incoming.forEach(({ edge }, position) => { edge.sourceNodeId = sources[position]! })
  payload.edges = edges
  return payload
}

describe('planWorkflowRerun — acceptance cases from the report', () => {
  it('1) 5 shots succeed, video-shot-5 failed → rerun only video-shot-5 + compose-final; everything else reused', () => {
    // A linear 5-shot graph without shared character cards, as the report's case 1 describes.
    const { payload, workflowId } = linearFiveShotWorkflow()
    const attempt = fullSuccessAttempt(payload, {
      workflowId,
      nodes: { 'video-shot-5': { status: 'failed', outputUrl: undefined, error: 'render timeout' } },
    })
    const report = reportAfterEditing(payload, runtimeOfAttempt(attempt))
    expect(report.passed).toBe(false)

    const plan = planWorkflowRerun(payload, attempt, report)
    expect(plan.valid).toBe(true)
    expect(plan.rerun).toEqual(['video-shot-5', 'compose-final'])
    expect(plan.reuse).toEqual(['video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4'])
    expect(plan.blocked).toEqual([])
    expect(nodePlan(plan, 'video-shot-5').reasons).toEqual(expect.arrayContaining(['qa-error', 'status-not-succeeded']))
    expect(nodePlan(plan, 'compose-final').reasons).toContain('upstream-rerun')
    expect(nodePlan(plan, 'video-shot-1').reasons).toEqual([])
  })

  it('2) charcard-2 failed → only shots that reference it rerun, then compose; others reused', () => {
    const payload = payloadClone()
    const attempt = fullSuccessAttempt(payload, {
      nodes: { 'charcard-2': { status: 'failed', outputUrl: undefined, error: 'image timeout' } },
    })
    const report = reportAfterEditing(payload, runtimeOfAttempt(attempt))
    expect(report.passed).toBe(false)

    const plan = planWorkflowRerun(payload, attempt, report)
    expect(plan.valid).toBe(true)
    // charcard-2 is referenced by video-shot-2, video-shot-4 and video-shot-5 (see materialize.ts).
    expect(plan.rerun).toEqual(['charcard-2', 'video-shot-2', 'video-shot-4', 'video-shot-5', 'compose-final'])
    expect(plan.reuse).toEqual(['charcard-1', 'charcard-3', 'ai-short-primary-image', 'video-shot-1', 'video-shot-3', 'video-shot-6'])
    expect(nodePlan(plan, 'video-shot-2').reasons).toContain('upstream-rerun')
    expect(nodePlan(plan, 'charcard-2').reasons).toEqual(expect.arrayContaining(['status-not-succeeded', 'qa-error']))
  })

  it('3) all succeeded, then video-shot-3 prompt edited → that node input-changed + compose rerun, rest reused', () => {
    const originalAttempt = fullSuccessAttempt(fixture.payload)
    const edited = payloadClone()
    const prompt = nodeOf(edited, 'video-shot-3').config.prompt ?? ''
    // Append to the prompt while keeping its @图片 tokens intact so the QA report still passes.
    nodeOf(edited, 'video-shot-3').config.prompt = `${prompt} 画面末尾雨丝更密，镜头缓慢推近。`

    const report = reportAfterEditing(edited, runtimeOfAttempt(originalAttempt))
    expect(report.passed).toBe(true) // the recorded outputs are still all valid; the graph merely changed
    const plan = planWorkflowRerun(edited, originalAttempt, report)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'video-shot-3').reasons).toContain('input-changed')
    expect(plan.rerun).toEqual(['video-shot-3', 'compose-final'])
    expect(plan.reuse).toEqual([...IMAGE_IDS, 'video-shot-1', 'video-shot-2', 'video-shot-4', 'video-shot-5', 'video-shot-6'])
  })

  it('4) inputs unchanged → rerun is empty and every executable node is reused', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const report = reportAfterEditing(fixture.payload, runtimeOfAttempt(attempt))
    const plan = planWorkflowRerun(fixture.payload, attempt, report)
    expect(plan.valid).toBe(true)
    expect(plan.rerun).toEqual([])
    expect(plan.blocked).toEqual([])
    expect(plan.reuse).toEqual([...IMAGE_IDS, ...VIDEO_IDS, 'compose-final'])
    expect(plan.counts).toEqual({ nodes: 11, rerun: 0, reuse: 11, blocked: 0, skipped: 0 })
    // Same for an edited payload with NO report passed: same-inputs reuse must still hold.
    expect(planWorkflowRerun(fixture.payload, attempt).rerun).toEqual([])
  })

  it('5) missing runtime entry or empty outputUrl → rerun (and compose reruns downstream)', () => {
    const attempt = fullSuccessAttempt(fixture.payload, {
      nodes: {
        'video-shot-2': { status: 'succeeded', outputUrl: '   ' },
      },
    })
    const report = reportAfterEditing(fixture.payload, runtimeOfAttempt(attempt))
    let plan = planWorkflowRerun(fixture.payload, attempt, report)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'video-shot-2').reasons).toEqual(expect.arrayContaining(['output-missing', 'qa-error']))
    expect(plan.rerun).toEqual(['video-shot-2', 'compose-final'])

    delete attempt.nodes['video-shot-6']
    plan = planWorkflowRerun(fixture.payload, attempt)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'video-shot-6').reasons).toContain('runtime-missing')
    expect(plan.rerun).toEqual(['video-shot-2', 'video-shot-6', 'compose-final'])
    expect(plan.reuse).toEqual([...IMAGE_IDS, 'video-shot-1', 'video-shot-3', 'video-shot-4', 'video-shot-5'])

    // Succeeded status without any output field; non-succeeded statuses all rerun.
    const emptyOutputs = fullSuccessAttempt(fixture.payload, {
      nodes: { 'video-shot-1': { outputUrl: undefined, outputs: {} } },
    })
    expect(nodePlan(planWorkflowRerun(fixture.payload, emptyOutputs), 'video-shot-1').reasons).toContain('output-missing')
    for (const status of ['failed', 'cancelled', 'timeout', 'pending', 'running'] as const) {
      const stopped = fullSuccessAttempt(fixture.payload, { nodes: { 'video-shot-1': { status } } })
      expect(nodePlan(planWorkflowRerun(fixture.payload, stopped), 'video-shot-1').reasons).toContain('status-not-succeeded')
    }
    // outputUrl may be omitted when a named output field holds the artifact (verifier lookup order).
    const namedOutput = fullSuccessAttempt(fixture.payload, {
      nodes: { 'video-shot-1': { outputUrl: undefined, outputs: { output_url: 'mock://named/clip.mp4' } } },
    })
    delete namedOutput.nodes['video-shot-1']!.outputUrl
    const namedPlan = planWorkflowRerun(fixture.payload, namedOutput)
    expect(nodePlan(namedPlan, 'video-shot-1').reasons).toEqual([])
    expect(namedPlan.reuse).toContain('video-shot-1')
    expect(namedPlan.rerun).toEqual([])
  })

  it('6) same inputs → two plans are identical field for field', () => {
    const payload = payloadClone()
    const attempt = fullSuccessAttempt(payload, {
      nodes: { 'video-shot-5': { status: 'failed', outputUrl: undefined } },
    })
    const report = reportAfterEditing(payload, runtimeOfAttempt(attempt))
    const first = planWorkflowRerun(payload, attempt, report)
    const second = planWorkflowRerun(structuredClone(payload), structuredClone(attempt), structuredClone(report))
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(first).toEqual(second)
  })
})

function linearFiveShotWorkflow(): { payload: WorkflowCreatePayload; workflowId: string } {
  // Five independent video shots feeding compose-final: no character cards, no @图片 prompts.
  const payload = payloadClone()
  payload.nodes = payload.nodes.filter((node) => !node.id.startsWith('charcard-') && node.id !== 'ai-short-primary-image' && node.id !== 'video-shot-6')
  payload.edges = payload.edges.filter((edge) => payload.nodes.some((node) => node.id === edge.sourceNodeId) && payload.nodes.some((node) => node.id === edge.targetNodeId))
  for (const [index, video] of payload.nodes.filter((node) => node.type === 'video').entries()) {
    video.config.image_url = undefined
    video.config.image_urls = undefined
    video.config.character = undefined
    video.config.prompt = `第 ${index + 1} 个独立镜头：雨夜的宿舍楼门口，镜头缓慢推近。`
  }
  const compose = nodeOf(payload, 'compose-final')
  compose.config.inputNodeIds = VIDEO_IDS.slice(0, 5)
  payload.edges = payload.edges.filter((edge) => !(edge.targetNodeId === 'compose-final' && edge.sourceNodeId === 'video-shot-6'))
  payload.shots = payload.shots.filter((shot) => shot.id !== 'shot-6')
  // The QA verifier expects an evenly split target duration (60s / 5 shots = 12s each) and
  // one shot per character mention; keep the 5-shot fixture self-consistent for the report.
  for (const shot of payload.shots) {
    shot.duration = 12
    shot.characterIds = []
    const video = payload.nodes.find((node) => node.id === shot.linkedNodeIds?.[0])
    if (video) {
      video.config.duration = 12
      video.config.prompt = `第 ${payload.shots.indexOf(shot) + 1} 个独立镜头：雨夜的宿舍楼门口，镜头缓慢推近。`
      video.config.character = undefined
    }
  }
  return { payload, workflowId: 'wf-five-shots' }
}

function runtimeOfAttempt(attempt: QaAttempt): Record<string, QaNodeRuntime> {
  const runtime: Record<string, QaNodeRuntime> = {}
  for (const [nodeId, entry] of Object.entries(attempt.nodes)) {
    runtime[nodeId] = entry
  }
  return runtime
}

describe('planWorkflowRerun — provenance, policy and evidence boundaries', () => {
  it('missing or blank fingerprint is NOT backfilled from new config: node reruns with fingerprint-missing', () => {
    const attempt = fullSuccessAttempt(fixture.payload, {
      nodes: { 'video-shot-2': { fingerprint: undefined } },
    })
    delete attempt.nodes['video-shot-2']!.fingerprint
    expect('fingerprint' in attempt.nodes['video-shot-2']!).toBe(false)
    const plan = planWorkflowRerun(fixture.payload, attempt, reportAfterEditing(fixture.payload, runtimeOfAttempt(attempt)))
    expect(nodePlan(plan, 'video-shot-2').reasons).toContain('fingerprint-missing')
    expect(nodePlan(plan, 'video-shot-2').recordedFingerprint).toBeUndefined()
    expect(plan.rerun).toEqual(['video-shot-2', 'compose-final'])
    expect(plan.reuse).toContain('video-shot-1')

    const blank = fullSuccessAttempt(fixture.payload, { nodes: { 'video-shot-2': { fingerprint: '   ' } } })
    const blankPlan = planWorkflowRerun(fixture.payload, blank)
    expect(nodePlan(blankPlan, 'video-shot-2').reasons).toContain('fingerprint-missing')
    expect(nodePlan(blankPlan, 'video-shot-2').recordedFingerprint).toBeUndefined()
    expect(blankPlan.rerun).toEqual(['video-shot-2', 'compose-final'])
    // The planner never writes evidence back into the caller's attempt.
    expect(attempt.nodes['video-shot-2']!.fingerprint).toBeUndefined()
  })

  it('an old attempt for another workflow is rejected, never reused', () => {
    // The workflow being planned carries its id; the attempt names a different one.
    const identifiedForMatch = { ...payloadClone(), id: fixture.workflowId }
    const attempt = fullSuccessAttempt(identifiedForMatch, { workflowId: 'wf-other' })
    const plan = planWorkflowRerun(identifiedForMatch, attempt)
    expect(plan.valid).toBe(false)
    expect(plan.reuse).toEqual([])
    expect(plan.blockers.map((blocker) => blocker.code)).toContain('attempt-mismatch')
    expect(plan.rerun).toContain('video-shot-1')
    // Same rejection when the payload carries its own stored id and the attempt names another one.
    const identified = { ...payloadClone(), id: 'wf-0001' }
    const otherPlan = planWorkflowRerun(identified, fullSuccessAttempt(identified, { workflowId: 'wf-0002' }))
    expect(otherPlan.valid).toBe(false)
    expect(otherPlan.reuse).toEqual([])
    expect(otherPlan.blockers.map((blocker) => blocker.code)).toContain('attempt-mismatch')
    // The matching workflow id is accepted.
    const accepted = planWorkflowRerun(identified, fullSuccessAttempt(identified, { workflowId: 'wf-0001' }))
    expect(accepted.valid).toBe(true)
    expect(accepted.reuse).toHaveLength(11)
    // An edited payload without its own id is planned against the workflow the attempt names.
    const edited = payloadClone()
    const adopted = planWorkflowRerun(edited, fullSuccessAttempt(edited))
    expect(adopted.valid).toBe(true)
    expect(adopted.workflowId).toBe(fixture.workflowId)
  })

  it('a different attempt number or bumped input is a new attempt: old records cannot be reused', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const plan = planWorkflowRerun(fixture.payload, { ...attempt, attemptNumber: 2 })
    expect(plan.valid).toBe(true)
    expect(plan.reuse).toEqual([])
    expect(plan.rerun).toHaveLength(11)
    for (const id of [...IMAGE_IDS, ...VIDEO_IDS, 'compose-final']) {
      expect(nodePlan(plan, id).reasons, id).toContain('input-changed')
    }
  })

  it('reusePolicy never forces every executable node to rerun, even with perfect evidence', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const report = reportAfterEditing(fixture.payload, runtimeOfAttempt(attempt))
    expect(report.passed).toBe(true)
    const never = planWorkflowRerun(fixture.payload, attempt, report, { reusePolicy: 'never' })
    expect(never.reusePolicy).toBe('never')
    expect(never.valid).toBe(true)
    expect(never.reuse).toEqual([])
    expect(never.rerun).toEqual([...IMAGE_IDS, ...VIDEO_IDS, 'compose-final'])
    for (const node of never.nodes) expect(node.reasons, node.nodeId).toContain('reuse-policy-never')
    expect(planWorkflowRerun(fixture.payload, attempt).reusePolicy).toBe('same-inputs')
  })

  it('rejects an unknown reusePolicy instead of silently defaulting', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    expect(() => planWorkflowRerun(fixture.payload, attempt, undefined, { reusePolicy: 'always' as never })).toThrowError(/same-inputs/)
  })

  it('requires an attempt with runId, workflowId and nodes arrays; bad targets throw typed errors', () => {
    expect(() => planWorkflowRerun(fixture.payload, undefined as never)).toThrowError(/runId/)
    expect(() => planWorkflowRerun({} as QaPlanWorkflowPayload, fullSuccessAttempt(fixture.payload))).toThrowError(/nodes and edges/)
    const noNodes = { runId: 'r', workflowId: fixture.workflowId, nodes: null as never }
    const plan = planWorkflowRerun(fixture.payload, noNodes)
    expect(plan.valid).toBe(false)
    expect(plan.reuse).toEqual([])
    expect(plan.blockers.map((blocker) => blocker.code)).toContain('attempt-invalid')
  })

  it('does not mutate payload, attempt or report', () => {
    const payload = payloadClone()
    const attempt = fullSuccessAttempt(payload, { nodes: { 'video-shot-5': { status: 'failed', outputUrl: undefined } } })
    const report = reportAfterEditing(payload, runtimeOfAttempt(attempt))
    const payloadSnapshot = JSON.stringify(payload)
    const attemptSnapshot = JSON.stringify(attempt)
    const reportSnapshot = JSON.stringify(report)
    planWorkflowRerun(payload, attempt, report)
    expect(JSON.stringify(payload)).toBe(payloadSnapshot)
    expect(JSON.stringify(attempt)).toBe(attemptSnapshot)
    expect(JSON.stringify(report)).toBe(reportSnapshot)
  })
})

describe('planWorkflowRerun — upstream artifact replacement, input order and fan-in', () => {
  it('replacing an upstream artifact URL invalidates that node and every consumer down to compose', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const swapped = payloadClone()
    // Same prompt, same node ids — only the source image URL of charcard-1 changed.
    nodeOf(swapped, 'charcard-1').config.image_url = 'mock://references/lx-new.png'
    const plan = planWorkflowRerun(swapped, attempt)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'charcard-1').reasons).toContain('input-changed')
    // charcard-1 feeds video-shot-1, 4 and 6; charcard-2/3 and the primary image are untouched.
    expect(plan.rerun).toEqual([
      'charcard-1',
      'video-shot-1', 'video-shot-4', 'video-shot-6', 'compose-final',
    ])
    expect(plan.reuse).toEqual(['charcard-2', 'charcard-3', 'ai-short-primary-image', 'video-shot-2', 'video-shot-3', 'video-shot-5'])
    for (const videoId of ['video-shot-1', 'video-shot-4', 'video-shot-6']) {
      expect(nodePlan(plan, videoId).reasons, videoId).toContain('input-changed')
    }
    expect(nodePlan(plan, 'compose-final').reasons).toContain('input-changed')
  })

  it('changing the resolved URL of a video consumer placeholder (image_url) invalidates only that consumer', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const switched = payloadClone()
    const video = nodeOf(switched, 'video-shot-3')
    video.config.image_url = '{{charcard-2.output_url}}'
    const plan = planWorkflowRerun(switched, attempt)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'video-shot-3').reasons).toContain('input-changed')
    expect(plan.rerun).toEqual(['video-shot-3', 'compose-final'])
  })

  it('swapping the order of video-shot-1 and video-shot-2 in compose invalidates the export: compose reruns, nothing else', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const swapped = swapComposeInputs(payloadClone(), 0, 1)
    const plan = planWorkflowRerun(swapped, attempt)
    expect(plan.valid).toBe(true)
    expect(plan.rerun).toEqual(['compose-final'])
    expect(nodePlan(plan, 'compose-final').reasons).toEqual(['input-changed'])
    expect(plan.reuse).toHaveLength(10)
    // Without any report the recorded fingerprint already proves the export is stale (the
    // swapped order hashes differently from what the attempt recorded).
    expect(nodePlan(plan, 'compose-final').recordedFingerprint).not.toBe(nodePlan(plan, 'compose-final').fingerprint)
  })

  it('a swap that leaves a structurally inconsistent compose (config order ≠ edges) is blocked, not scheduled', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const brokenOrder = payloadClone()
    const compose = nodeOf(brokenOrder, 'compose-final')
    const inputs = [...(compose.config.inputNodeIds ?? [])]
    ;[inputs[0], inputs[1]] = [inputs[1]!, inputs[0]!]
    compose.config.inputNodeIds = inputs // edges keep the original order: the graph contradicts itself
    const plan = planWorkflowRerun(brokenOrder, attempt)
    expect(plan.valid).toBe(false)
    expect(nodePlan(plan, 'compose-final').action).toBe('blocked')
    expect(nodePlan(plan, 'compose-final').reasons).toContain('invalid-reference')
    expect(plan.rerun).not.toContain('compose-final')
    expect(plan.reuse).toHaveLength(10)
    const report = verifyStoryboardWorkflow({ ...brokenOrder, runtime: runtimeOfAttempt(attempt) })
    expect(report.issues.map((issue) => issue.code)).toContain('compose-input-order')
  })

  it('compose record.inputs proves a swap even when a handcrafted fingerprint matches', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const composeRecord = attempt.nodes['compose-final']!
    // The attempt recorded which resolved artifact each concat slot consumed, in order.
    composeRecord.inputs = {
      'inputNodeIds[0]': 'mock://artifacts/video-shot-1/v1',
      'inputNodeIds[1]': 'mock://artifacts/video-shot-2/v1',
      'inputNodeIds[2]': 'mock://artifacts/video-shot-3/v1',
      'inputNodeIds[3]': 'mock://artifacts/video-shot-4/v1',
      'inputNodeIds[4]': 'mock://artifacts/video-shot-5/v1',
      'inputNodeIds[5]': 'mock://artifacts/video-shot-6/v1',
    }
    const clean = planWorkflowRerun(fixture.payload, attempt)
    expect(clean.rerun).toEqual([])
    expect(clean.reuse).toHaveLength(11)

    // Same config, same node ids: only the recorded artifact of slot 1 was replaced. The
    // recorded inputs prove the export is stale even if compose's own fingerprint matched.
    const replaced = structuredClone(attempt)
    replaced.nodes['video-shot-2']!.outputUrl = 'mock://artifacts/video-shot-2/v2'
    replaced.nodes['compose-final']!.fingerprint = nodeFingerprint(fixture.payload, 'compose-final')
    const plan = planWorkflowRerun(fixture.payload, replaced)
    expect(nodePlan(plan, 'compose-final').reasons).toContain('input-changed')
    expect(plan.rerun).toEqual(['compose-final'])
  })

  it('a video edit adding a NEW upstream input edge changes its fingerprint and propagates', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const edited = payloadClone()
    const extraEdge: WorkflowEdge = { id: 'edge-extra-charcard-3-to-shot-1', sourceNodeId: 'charcard-3', targetNodeId: 'video-shot-1' }
    edited.edges.push(extraEdge)
    const plan = planWorkflowRerun(edited, attempt)
    expect(nodePlan(plan, 'video-shot-1').reasons).toContain('input-changed')
    expect(plan.rerun).toEqual(['video-shot-1', 'compose-final'])
  })
})

describe('planWorkflowRerun — invalid references and cycles block explicitly', () => {
  function expectBlocked(plan: QaRerunPlan, code: string): void {
    expect(plan.valid).toBe(false)
    expect(plan.blockers.map((blocker) => blocker.code)).toContain(code)
    expect(plan.reuse).not.toContain('compose-final')
  }

  it('placeholder to an unknown node blocks the consumer and its downstream, not unrelated nodes', () => {
    const payload = payloadClone()
    nodeOf(payload, 'video-shot-2').config.image_urls = ['{{charcard-404.output_url}}']
    const plan = planWorkflowRerun(payload, fullSuccessAttempt(fixture.payload))
    expectBlocked(plan, 'invalid-reference')
    expect(nodePlan(plan, 'video-shot-2').action).toBe('blocked')
    expect(nodePlan(plan, 'compose-final').action).toBe('blocked')
    expect(nodePlan(plan, 'compose-final').reasons).toContain('upstream-blocked')
    expect(plan.rerun).not.toContain('video-shot-2')
    expect(plan.rerun).not.toContain('compose-final')
    expect(plan.reuse).toContain('video-shot-1')
  })

  it('a placeholder to an unknown artifact field blocks the plan', () => {
    const payload = payloadClone()
    nodeOf(payload, 'video-shot-2').config.image_urls = ['{{charcard-2.not_a_field}}']
    const plan = planWorkflowRerun(payload, fullSuccessAttempt(fixture.payload))
    expectBlocked(plan, 'invalid-reference')
    expect(nodePlan(plan, 'video-shot-2').action).toBe('blocked')
  })

  it('a placeholder to a static text node is an invalid reference', () => {
    const payload = payloadClone()
    payload.nodes.push({ id: 'note', type: 'text', config: { prompt: 'static' } })
    nodeOf(payload, 'video-shot-1').config.image_url = '{{note.output_url}}'
    const plan = planWorkflowRerun(payload, fullSuccessAttempt(payload))
    expectBlocked(plan, 'invalid-reference')
    expect(nodePlan(plan, 'video-shot-1').reasons).toContain('invalid-reference')
  })

  it('a malformed artifact template blocks the consumer', () => {
    const payload = payloadClone()
    nodeOf(payload, 'video-shot-1').config.image_url = 'http://cdn.example/{{ai-short-primary-image.output_url}}'
    const plan = planWorkflowRerun(payload, fullSuccessAttempt(fixture.payload))
    expectBlocked(plan, 'invalid-reference')
    expect(nodePlan(plan, 'video-shot-1').action).toBe('blocked')
  })

  it('a valid placeholder whose upstream has NO record is a rerun (missing history), not a block', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    delete attempt.nodes['ai-short-primary-image']
    const plan = planWorkflowRerun(fixture.payload, attempt)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'ai-short-primary-image').reasons).toContain('runtime-missing')
    for (const id of VIDEO_IDS) expect(nodePlan(plan, id).reasons, id).toContain('upstream-rerun')
    expect(plan.rerun).toEqual(['ai-short-primary-image', ...VIDEO_IDS, 'compose-final'])
    expect(plan.reuse).toEqual(['charcard-1', 'charcard-2', 'charcard-3'])
  })

  it('a valid placeholder whose upstream FAILED reruns the consumer even if it claims success', () => {
    const attempt = fullSuccessAttempt(fixture.payload, {
      nodes: { 'charcard-1': { status: 'failed' } },
    })
    const plan = planWorkflowRerun(fixture.payload, attempt)
    expect(plan.valid).toBe(true)
    expect(plan.rerun).toEqual(['charcard-1', 'video-shot-1', 'video-shot-4', 'video-shot-6', 'compose-final'])
    expect(nodePlan(plan, 'video-shot-1').reasons).toContain('upstream-rerun')
    expect(nodePlan(plan, 'video-shot-1').reasons).toContain('runtime-missing')
  })

  it('a valid placeholder whose upstream recorded an empty artifact reruns the consumer', () => {
    const attempt = fullSuccessAttempt(fixture.payload, {
      nodes: { 'charcard-3': { outputUrl: '  ' } },
    })
    const plan = planWorkflowRerun(fixture.payload, attempt)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'video-shot-2').reasons).toContain('upstream-rerun')
    expect(nodePlan(plan, 'video-shot-2').reasons).toContain('runtime-missing')
    expect(plan.rerun).toContain('charcard-3')
    expect(plan.rerun).toContain('video-shot-2')
  })

  it('dangling edges (unknown source or target) block the plan and the node they claim to feed', () => {
    const badSource = payloadClone()
    badSource.edges.push({ id: 'edge-ghost', sourceNodeId: 'ghost-node', targetNodeId: 'video-shot-1' })
    const sourcePlan = planWorkflowRerun(badSource, fullSuccessAttempt(fixture.payload))
    expectBlocked(sourcePlan, 'invalid-reference')
    // The dangling edge names video-shot-1 as its target, so that node is blocked, not reused,
    // and its downstream compose is blocked transitively. Unrelated nodes stay reusable.
    expect(nodePlan(sourcePlan, 'video-shot-1').action).toBe('blocked')
    expect(nodePlan(sourcePlan, 'compose-final').action).toBe('blocked')
    expect(nodePlan(sourcePlan, 'compose-final').reasons).toContain('upstream-blocked')
    expect(sourcePlan.rerun).not.toContain('video-shot-1')
    expect(sourcePlan.reuse).toContain('video-shot-2')

    const badTarget = payloadClone()
    badTarget.edges.push({ id: 'edge-ghost-target', sourceNodeId: 'video-shot-1', targetNodeId: 'nowhere' })
    const targetPlan = planWorkflowRerun(badTarget, fullSuccessAttempt(fixture.payload))
    expectBlocked(targetPlan, 'invalid-reference')
    // The unknown target cannot be scheduled; the named source cannot be trusted to have run.
    expect(nodePlan(targetPlan, 'video-shot-1').action).toBe('blocked')
    expect(nodePlan(targetPlan, 'compose-final').action).toBe('blocked')
    expect(targetPlan.reuse).not.toContain('video-shot-1')
    // No node is scheduled at all while a structural blocker is present.
    expect(targetPlan.rerun).toEqual([])
  })

  it('compose input list errors block: unknown input, duplicate input, missing edge, wrong edge order, self input', () => {
    const unknownInput = payloadClone()
    nodeOf(unknownInput, 'compose-final').config.inputNodeIds = [...(nodeOf(unknownInput, 'compose-final').config.inputNodeIds ?? []).slice(0, 5), 'video-shot-404']
    expectBlocked(planWorkflowRerun(unknownInput, fullSuccessAttempt(fixture.payload)), 'invalid-reference')

    const duplicateInput = payloadClone()
    nodeOf(duplicateInput, 'compose-final').config.inputNodeIds = ['video-shot-1', 'video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4', 'video-shot-5']
    expectBlocked(planWorkflowRerun(duplicateInput, fullSuccessAttempt(fixture.payload)), 'invalid-reference')

    const drainedCompose = payloadClone()
    nodeOf(drainedCompose, 'compose-final').config.inputNodeIds = []
    expectBlocked(planWorkflowRerun(drainedCompose, fullSuccessAttempt(fixture.payload)), 'compose-inputs-missing')

    const missingEdge = payloadClone()
    missingEdge.edges = missingEdge.edges.filter((edge) => !(edge.targetNodeId === 'compose-final' && edge.sourceNodeId === 'video-shot-4'))
    expectBlocked(planWorkflowRerun(missingEdge, fullSuccessAttempt(fixture.payload)), 'compose-inputs-missing')

    const wrongEdgeOrder = payloadClone()
    const incomingIndices = wrongEdgeOrder.edges.map((edge, index) => (edge.targetNodeId === 'compose-final' ? index : -1)).filter((index) => index >= 0)
    ;[wrongEdgeOrder.edges[incomingIndices[0]!]!.sourceNodeId, wrongEdgeOrder.edges[incomingIndices[1]!]!.sourceNodeId] =
      [wrongEdgeOrder.edges[incomingIndices[1]!]!.sourceNodeId, wrongEdgeOrder.edges[incomingIndices[0]!]!.sourceNodeId]
    expectBlocked(planWorkflowRerun(wrongEdgeOrder, fullSuccessAttempt(fixture.payload)), 'invalid-reference')

    const selfInput = payloadClone()
    nodeOf(selfInput, 'compose-final').config.inputNodeIds = [...(nodeOf(selfInput, 'compose-final').config.inputNodeIds ?? []), 'compose-final']
    expectBlocked(planWorkflowRerun(selfInput, fullSuccessAttempt(fixture.payload)), 'dependency-cycle')
  })

  it('a dependency cycle (A→B→A) blocks every member and every downstream node; no infinite recursion', () => {
    const cyclic = payloadClone()
    cyclic.edges.push({ id: 'edge-video1-to-card1', sourceNodeId: 'video-shot-1', targetNodeId: 'charcard-1' })
    const plan = planWorkflowRerun(cyclic, fullSuccessAttempt(fixture.payload))
    expect(plan.valid).toBe(false)
    expect(plan.blockers.map((blocker) => blocker.code)).toContain('dependency-cycle')
    expect(nodePlan(plan, 'charcard-1').action).toBe('blocked')
    expect(nodePlan(plan, 'video-shot-1').action).toBe('blocked')
    expect(nodePlan(plan, 'compose-final').action).toBe('blocked')
    expect(nodePlan(plan, 'compose-final').reasons).toContain('upstream-blocked')
    expect(plan.reuse).not.toContain('video-shot-1')
    expect(plan.reuse).not.toContain('compose-final')
    // Unrelated nodes stay reusable.
    expect(plan.reuse).toEqual(expect.arrayContaining(['charcard-2', 'charcard-3', 'video-shot-2', 'video-shot-3']))
  })

  it('a self-loop on a non-compose node is a cycle; a self-loop on compose is reported too', () => {
    const selfLoop = payloadClone()
    selfLoop.edges.push({ id: 'edge-self', sourceNodeId: 'video-shot-3', targetNodeId: 'video-shot-3' })
    let plan = planWorkflowRerun(selfLoop, fullSuccessAttempt(fixture.payload))
    expect(plan.valid).toBe(false)
    expect(nodePlan(plan, 'video-shot-3').reasons).toContain('dependency-cycle')
    expect(nodePlan(plan, 'compose-final').action).toBe('blocked')

    const composeLoop = payloadClone()
    composeLoop.edges.push({ id: 'edge-compose-self', sourceNodeId: 'compose-final', targetNodeId: 'compose-final' })
    plan = planWorkflowRerun(composeLoop, fullSuccessAttempt(fixture.payload))
    expect(plan.valid).toBe(false)
    expect(nodePlan(plan, 'compose-final').reasons).toContain('dependency-cycle')
  })

  it('duplicate node ids are rejected as ambiguous', () => {
    const duplicated = payloadClone()
    duplicated.nodes.push(structuredClone(nodeOf(duplicated, 'video-shot-1')))
    const plan = planWorkflowRerun(duplicated, fullSuccessAttempt(fixture.payload))
    expect(plan.valid).toBe(false)
    expect(plan.blockers.map((blocker) => blocker.code)).toContain('dependency-cycle')
  })

  it('plan remains deterministic when blocked', () => {
    const cyclic = payloadClone()
    cyclic.edges.push({ id: 'edge-cycle', sourceNodeId: 'video-shot-2', targetNodeId: 'charcard-2' })
    const attempt = fullSuccessAttempt(fixture.payload)
    expect(planWorkflowRerun(cyclic, attempt)).toEqual(planWorkflowRerun(cyclic, attempt))
  })
})

describe('planWorkflowRerun — QA report attribution', () => {
  it('node QA error forces that node to rerun and propagates downstream even when the fingerprint matches', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const report = verifyStoryboardWorkflow({ ...fixture.payload, runtime: runtimeOfAttempt(attempt) })
    // Structurally valid, succeeded runtime, but a host-supplied error pins the QQ rule to a node.
    const withError: QaReport = {
      ...report,
      passed: false,
      issues: [
        ...report.issues,
        { ruleId: 'shot-parameters', severity: 'error', code: 'host-content-reject', message: 'visual reviewer rejected shot 3', suggestion: 'regenerate', nodeId: 'video-shot-3' },
      ],
    }
    const plan = planWorkflowRerun(fixture.payload, attempt, withError)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'video-shot-3').reasons).toContain('qa-error')
    expect(plan.rerun).toEqual(['video-shot-3', 'compose-final'])
    expect(plan.reuse).toContain('video-shot-1')
  })

  it('warnings never force rerun; an empty passing report reuses everything', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const report = verifyStoryboardWorkflow(fixture.payload) // static mode: warnings only
    expect(report.passed).toBe(true)
    const plan = planWorkflowRerun(fixture.payload, attempt, report)
    expect(plan.rerun).toEqual([])
    expect(plan.reuse).toHaveLength(11)
  })

  it('a workflow-level error (no nodeId) blocks the whole plan with qa-ambiguous-error', () => {
    const attempt = fullSuccessAttempt(fixture.payload)
    const report: QaReport = {
      ...reportAfterEditing(fixture.payload, runtimeOfAttempt(attempt)),
      passed: false,
      issues: [{ ruleId: 'shot-parameters', severity: 'error', code: 'project-aspect-ratio-invalid', message: 'bad aspect ratio', suggestion: 'fix' }],
    }
    const plan = planWorkflowRerun(fixture.payload, attempt, report)
    expect(plan.valid).toBe(false)
    expect(plan.blockers.map((blocker) => blocker.code)).toContain('qa-ambiguous-error')
  })

  it('an error naming an unknown node or a non-executable node blocks the whole plan', () => {
    const payload = payloadClone()
    payload.nodes.push({ id: 'note', type: 'text', config: { prompt: 'static' } })
    const attempt = fullSuccessAttempt(payload)
    const base = reportAfterEditing(payload, runtimeOfAttempt(attempt))
    const withIssue = (nodeId: string): QaReport => ({
      ...base,
      passed: false,
      issues: [{ ruleId: 'execution-status', severity: 'error', code: 'oracle-reject', message: 'rejected', suggestion: 'fix', nodeId }],
    })
    for (const nodeId of ['ghost', 'note']) {
      const plan = planWorkflowRerun(payload, attempt, withIssue(nodeId))
      expect(plan.valid, nodeId).toBe(false)
      expect(plan.blockers.map((blocker) => blocker.code), nodeId).toContain('qa-ambiguous-error')
    }
  })

  it('verifyStoryboardWorkflow on the demo failed attempt produces node-attributed errors and a valid plan', () => {
    const attempt = fullSuccessAttempt(fixture.payload, {
      nodes: { 'video-shot-5': { status: 'failed', outputUrl: undefined, error: 'mock render timeout' } },
    })
    const report = reportAfterEditing(fixture.payload, runtimeOfAttempt(attempt))
    expect(report.issues.filter((issue) => issue.severity === 'error').every((issue) => issue.nodeId === 'video-shot-5')).toBe(true)
    expect(report.stats.errors).toBe(3)
    expect(report.score).toBe(40)
    const plan = planWorkflowRerun(fixture.payload, attempt, report)
    expect(plan.valid).toBe(true)
    // Only video-shot-5 failed. The other five shots succeeded with the same inputs they have
    // now, so their recorded artifacts are reusable; the failed shot and its compose rerun.
    expect(plan.reuse).toEqual([...IMAGE_IDS, 'video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4', 'video-shot-6'])
    expect(plan.rerun).toEqual(['video-shot-5', 'compose-final'])
    expect(nodePlan(plan, 'video-shot-5').reasons).toEqual(expect.arrayContaining(['qa-error', 'status-not-succeeded']))
    expect(nodePlan(plan, 'compose-final').reasons).toContain('upstream-rerun')
  })
})

describe('materializeAiShortStoryboard — video-inspired graph end to end', () => {
  it('audio node reruns only its referencing video, and compose; unrelated shots reuse', () => {
    const ports = createMockPorts()
    void ports
    const graph = materializeAiShortStoryboard({
      project: {
        projectType: 'short_drama',
        workflowMode: 'ai_short_video_inspired',
        concept: 'night rooftop',
        targetDuration: 20,
        aspectRatio: '9:16',
      },
      beats: [0, 1].map((index) => ({ id: `beat-${index + 1}`, type: 'custom' as const, title: `Stage ${index + 1}`, summary: 'stage', sortOrder: index })),
      shots: [
        { id: 'shot-1', title: 'Opening', beatType: 'opening', duration: 5, scene: 'rooftop', action: 'walks', camera: 'tracking', promptDraft: 'A rainy rooftop opening shot.', characterIds: [], linkedNodeIds: [], status: 'ready' },
        { id: 'shot-2', title: 'Reply', beatType: 'ending', duration: 5, scene: 'rooftop', action: 'speaks', camera: 'close', promptDraft: 'A close-up reply.', dialogue: '这一次，换我先开口。', characterIds: [], linkedNodeIds: [], status: 'ready' },
      ],
      characters: [],
    })
    const payload: QaPlanWorkflowPayload = { id: 'wf-inspired', ...graph }
    expect(graph.nodes.some((node) => node.id === 'audio-shot-2')).toBe(true)
    expect(payload.edges.some((edge) => edge.sourceNodeId === 'audio-shot-2' && edge.targetNodeId === 'video-shot-2')).toBe(true)

    const nodes: QaAttempt['nodes'] = {}
    for (const node of graph.nodes) {
      if (node.type === 'text') continue
      nodes[node.id] = {
        status: 'succeeded',
        outputUrl: `mock://artifacts/${node.id}`,
        ...(node.id === 'audio-shot-2' ? { outputs: { audio_url: `mock://artifacts/${node.id}` } } : {}),
        fingerprint: nodeFingerprint(payload, node.id),
      }
    }
    const attempt: QaAttempt = { runId: 'run-1', workflowId: 'wf-inspired', nodes }
    const report = verifyStoryboardWorkflow({ ...payload, runtime: runtimeOfAttempt(attempt) })
    expect(report.passed).toBe(true)
    expect(planWorkflowRerun(payload, attempt, report).rerun).toEqual([])

    // Changing the audio script changes the audio node, only the video consuming audio_url, compose.
    const edited = structuredClone(payload)
    nodeOf(edited, 'audio-shot-2').config.script = '这一次，换你先开口。'
    const plan = planWorkflowRerun(edited, attempt, report)
    expect(plan.valid).toBe(true)
    expect(nodePlan(plan, 'audio-shot-2').reasons).toContain('input-changed')
    expect(plan.rerun).toEqual(['video-shot-2', 'audio-shot-2', 'compose-final'])
    expect(plan.reuse).toEqual(['image-shot-1', 'video-shot-1', 'image-shot-2'])
  })
})

describe('in-place retry: after partial repair the same attempt is re-planned, not restarted', () => {
  /** The fixture recorded as attempt 1 with video-shot-5 failed: the generic shape of the demo defect. */
  function failedAttemptAt1(payload: QaPlanWorkflowPayload): { attempt: QaAttempt, runtime: Record<string, QaNodeRuntime> } {
    const runtime: Record<string, QaNodeRuntime> = {}
    for (const node of payload.nodes) {
      if (node.type === 'text') continue
      runtime[node.id] = { status: 'succeeded', outputUrl: `mock://artifacts/${node.id}/attempt-1` }
    }
    runtime['video-shot-5'] = { status: 'failed', error: 'mock render timeout' }
    // The failed entry has no artifact: what actually came out of the failed attempt.
    const nodes: QaAttempt['nodes'] = {}
    for (const [nodeId, entry] of Object.entries(runtime)) {
      nodes[nodeId] = recordNodeRetry(payload, { nodeId, attemptNumber: 1, runtime: entry }).evidence
    }
    const inputs = resolveRecordedInputs(payload, nodes)
    for (const nodeId of Object.keys(nodes)) {
      if (inputs[nodeId]) nodes[nodeId] = { ...nodes[nodeId]!, inputs: inputs[nodeId] }
    }
    return { attempt: { runId: 'run-1', workflowId: fixture.workflowId, attemptNumber: 1, nodes }, runtime }
  }

  it('local retry keeps attemptNumber and the recorded evidence of untouched nodes verbatim', () => {
    const payload = { ...payloadClone(), id: fixture.workflowId }
    const { attempt, runtime } = failedAttemptAt1(payload)
    const failedReport = reportAfterEditing(payload, runtime)
    expect(failedReport.passed).toBe(false)

    const firstPlan = planWorkflowRerun(payload, attempt, failedReport)
    expect(firstPlan.valid).toBe(true)
    expect(firstPlan.reuse).toEqual(['charcard-1', 'charcard-2', 'charcard-3', 'ai-short-primary-image', 'video-shot-1', 'video-shot-2', 'video-shot-3', 'video-shot-4', 'video-shot-6'])
    expect(firstPlan.rerun).toEqual(['video-shot-5', 'compose-final'])

    // The host executes exactly plan.rerun within the SAME attempt (no attemptNumber bump).
    const retriedRuntime = { ...runtime }
    for (const nodeId of firstPlan.rerun) retriedRuntime[nodeId] = { status: 'succeeded', outputUrl: `mock://artifacts/${nodeId}/attempt-1-retry` }
    const applied = recordNodeRetries(payload, attempt, firstPlan.rerun, retriedRuntime)
    expect(applied.attemptNumber).toBe(1)
    expect(Object.keys(applied.nodes)).toEqual(['video-shot-5', 'compose-final'])
    expect(applied.supersedes).toEqual(['video-shot-5:failed'])
    const repaired = carryForwardAttempt(attempt, applied)
    expect(repaired.runId).toBe('run-1')
    expect(repaired.attemptNumber).toBe(1)
    expect(repaired.workflowId).toBe(attempt.workflowId)

    const repairedReport = reportAfterEditing(payload, retriedRuntime)
    expect(repairedReport.passed).toBe(true)
    expect(repairedReport.score).toBe(100)
    const secondPlan = planWorkflowRerun(payload, repaired, repairedReport)
    expect(secondPlan.valid).toBe(true)
    expect(secondPlan.blockers).toEqual([])
    expect(secondPlan.counts).toEqual({ nodes: 11, rerun: 0, reuse: 11, blocked: 0, skipped: 0 })
    expect(secondPlan.rerun).toEqual([])
    expect(secondPlan.reuse).toEqual(firstPlan.reuse.filter((id) => id !== 'video-shot-5').concat('video-shot-5', 'compose-final').sort((a, b) => payload.nodes.findIndex((n) => n.id === a) - payload.nodes.findIndex((n) => n.id === b)))
    // Untouched records are the very same objects (not recomputed from current config).
    for (const nodeId of ['charcard-1', 'video-shot-1', 'video-shot-6']) {
      expect(repaired.nodes[nodeId]).toBe(attempt.nodes[nodeId])
      expect(secondPlan.nodes.find((n) => n.nodeId === nodeId)?.action).toBe('reuse')
    }
    for (const node of secondPlan.nodes) expect(node.reasons, node.nodeId).toEqual([])
    // The repaired attempt still records what compose actually consumed for its new inputs.
    expect(repaired.nodes['compose-final']?.inputs?.['inputNodeIds[4]']).toBe('mock://artifacts/video-shot-5/attempt-1-retry')
    expect(repaired.nodes['compose-final']?.inputs?.['inputNodeIds[0]']).toBe('mock://artifacts/video-shot-1/attempt-1')

    // The original failed record was not mutated by the retry.
    expect(attempt.nodes['video-shot-5']?.status).toBe('failed')
    expect(attempt.nodes['compose-final']?.outputUrl).toBe('mock://artifacts/compose-final/attempt-1')
  })

  it('without changes after repair a third planning pass again schedules nothing (idempotent)', () => {
    const payload = { ...payloadClone(), id: fixture.workflowId }
    const { attempt, runtime } = failedAttemptAt1(payload)
    const failedReport = reportAfterEditing(payload, runtime)
    const firstPlan = planWorkflowRerun(payload, attempt, failedReport)
    const retriedRuntime = { ...runtime }
    for (const nodeId of firstPlan.rerun) retriedRuntime[nodeId] = { status: 'succeeded', outputUrl: `mock://artifacts/${nodeId}/attempt-1-retry` }
    const repaired = carryForwardAttempt(attempt, recordNodeRetries(payload, attempt, firstPlan.rerun, retriedRuntime))
    const repairedReport = reportAfterEditing(payload, retriedRuntime)
    const second = planWorkflowRerun(payload, repaired, repairedReport)
    const third = planWorkflowRerun(payload, repaired, repairedReport)
    expect(third).toEqual(second)
    expect(third.rerun).toEqual([])
    expect(third.counts.reuse).toBe(11)

    // A real edit after the repair still invalidates only what it must: changing shot 2 reruns it + compose.
    const edited = { ...payload, nodes: payload.nodes.map((node) => node.id === 'video-shot-2' ? { ...node, config: { ...node.config, prompt: 'A completely different prompt for shot two.' } } : node) }
    const afterEdit = planWorkflowRerun(edited, repaired, repairedReport)
    expect(afterEdit.rerun).toEqual(['video-shot-2', 'compose-final'])
    expect(afterEdit.reuse).toHaveLength(9)
    expect(afterEdit.reuse).toContain('video-shot-5')
  })

  it('a new whole-workflow attempt (attemptNumber 2) still invalidates every recorded node', () => {
    const payload = { ...payloadClone(), id: fixture.workflowId }
    const { attempt, runtime } = failedAttemptAt1(payload)
    const firstPlan = planWorkflowRerun(payload, attempt, reportAfterEditing(payload, runtime))
    const retriedRuntime = { ...runtime }
    for (const nodeId of firstPlan.rerun) retriedRuntime[nodeId] = { status: 'succeeded', outputUrl: `mock://artifacts/${nodeId}/attempt-1-retry` }
    const repaired = carryForwardAttempt(attempt, recordNodeRetries(payload, attempt, firstPlan.rerun, retriedRuntime))
    expect(planWorkflowRerun(payload, { ...repaired, attemptNumber: 2 }).counts.rerun).toBe(11)
    // carryForwardAttempt refuses to smuggle a different attempt number in as a local retry.
    expect(() => carryForwardAttempt(repaired, { runId: 'run-1', workflowId: repaired.workflowId, attemptNumber: 2, nodes: {} })).toThrowError(/keep.*in place|attemptNumber/)
  })

  it('replaces only what the host recorded; missing or unrecorded reruns are errors, never backfilled', () => {
    const payload = { ...payloadClone(), id: fixture.workflowId }
    const { attempt, runtime } = failedAttemptAt1(payload)
    const firstPlan = planWorkflowRerun(payload, attempt, reportAfterEditing(payload, runtime))
    // The host claims it reran both nodes but never recorded compose-final.
    const partial: Record<string, QaNodeRuntime> = { ...runtime, 'video-shot-5': { status: 'succeeded' as const, outputUrl: 'mock://artifacts/video-shot-5/attempt-1-retry' } }
    delete partial['compose-final']
    expect(() => recordNodeRetries(payload, attempt, firstPlan.rerun, partial)).toThrowError(/compose-final/)

    // The host really only re-ran video-shot-5 and recorded it; compose keeps its recorded
    // entry (inputs recorded without slot 4, its producer had failed). Now shot 5 resolves to a
    // new artifact, so compose's recorded export was made without that input → compose reruns.
    const shotFixed = { ...runtime, 'video-shot-5': { status: 'succeeded' as const, outputUrl: 'mock://artifacts/video-shot-5/attempt-1-retry' } }
    expect(attempt.nodes['compose-final']?.inputs?.['inputNodeIds[4]']).toBeUndefined()
    expect(attempt.nodes['compose-final']?.inputs?.['inputNodeIds[0]']).toBe('mock://artifacts/video-shot-1/attempt-1')
    const onlyShot = recordNodeRetries(payload, attempt, ['video-shot-5'], shotFixed)
    expect(onlyShot.nodes['video-shot-5']?.status).toBe('succeeded')
    const half = carryForwardAttempt(attempt, onlyShot)
    expect(half.nodes['compose-final']).toBe(attempt.nodes['compose-final'])
    const halfPlan = planWorkflowRerun(payload, half, reportAfterEditing(payload, shotFixed))
    expect(halfPlan.valid).toBe(true)
    expect(halfPlan.rerun).toEqual(['compose-final'])
    expect(nodePlan(halfPlan, 'compose-final').reasons).toContain('input-changed')
    expect(halfPlan.reuse).toHaveLength(10)
    expect(halfPlan.reuse).toContain('video-shot-5')
    // …and once compose is re-recorded too, nothing is left to run.
    const full = recordNodeRetries(payload, half, halfPlan.rerun, { ...shotFixed, 'compose-final': { status: 'succeeded', outputUrl: 'mock://artifacts/compose-final/attempt-1-retry' } })
    const finalAttempt = carryForwardAttempt(half, full)
    expect(finalAttempt.nodes['compose-final']?.inputs?.['inputNodeIds[4]']).toBe('mock://artifacts/video-shot-5/attempt-1-retry')
    expect(planWorkflowRerun(payload, finalAttempt, reportAfterEditing(payload, shotFixed)).rerun).toEqual([])

    // A failure cannot be overwritten by evidence without the explicit supersession.
    const retry = recordNodeRetries(payload, attempt, ['video-shot-5'], shotFixed)
    expect(retry.supersedes).toEqual(['video-shot-5:failed'])
    expect(() => carryForwardAttempt(attempt, { ...retry, supersedes: undefined })).toThrowError(/supersession/)
    // Superseding something that did not fail, or a different node than the new evidence, throws.
    expect(() => carryForwardAttempt(attempt, { ...retry, supersedes: ['charcard-1:failed'] })).toThrowError(/supersession|succeeded record|must be replaced/)
    expect(() => carryForwardAttempt(attempt, { ...retry, supersedes: ['video-shot-5:failed', 'video-shot-1:failed'] })).toThrowError(/must be replaced/)
    // Inherited history: an untouched failed shot is never silently forgotten.
    const untouched = carryForwardAttempt(attempt, { runId: attempt.runId, workflowId: attempt.workflowId, nodes: { 'charcard-1': { status: 'succeeded', outputUrl: 'mock://artifacts/charcard-1/attempt-1-again' } } })
    expect(untouched.nodes['video-shot-5']?.status).toBe('failed')
    const untouchedPlan = planWorkflowRerun(payload, untouched, reportAfterEditing(payload, runtime))
    expect(untouchedPlan.rerun).toEqual(expect.arrayContaining(['video-shot-5', 'compose-final']))
    expect(nodePlan(untouchedPlan, 'video-shot-5').reasons).toContain('status-not-succeeded')
  })

  it('recordNodeRetry pins the fingerprint to the attempt number that produced the artifact', () => {
    const payload = { ...payloadClone(), id: fixture.workflowId }
    const runtime: QaNodeRuntime = { status: 'succeeded', outputUrl: 'mock://artifacts/video-shot-5/attempt-1' }
    const atOne = recordNodeRetry(payload, { nodeId: 'video-shot-5', runtime })
    expect(atOne.evidence.fingerprint).toBe(nodeFingerprint(payload, 'video-shot-5', 1))
    expect(atOne.evidence.fingerprint).not.toBe(nodeFingerprint(payload, 'video-shot-5', 2))
    expect(recordNodeRetry(payload, { nodeId: 'video-shot-5', attemptNumber: 2, runtime }).evidence.fingerprint).toBe(nodeFingerprint(payload, 'video-shot-5', 2))
    expect(() => recordNodeRetry(payload, { nodeId: 'no-such-node', runtime })).toThrowError(/does not exist/)
  })
})

describe('offline CLI — replay-shot.ts and qa-only.ts against real demo output', () => {
  let demoDir: string
  let workDir: string

  beforeAll(async () => {
    // The CLI tests run against a clean checkout too: `tmp/` is gitignored and does not exist
    // there, so the working directory comes from the OS temp dir (as the other suites do).
    workDir = await mkdtemp(path.join(os.tmpdir(), 'shotgraph-rerun-cli-'))
    demoDir = path.join(workDir, 'demo')
    const ports = createMockPorts()
    void ports
    const { runDemo } = await import('../examples/demo')
    await runDemo({ outputDir: demoDir })
  })

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  async function runTsx(script: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [tsxCli, path.join(repoRoot, 'examples', script), ...args], {
        cwd: repoRoot,
        env: { ...process.env, NO_COLOR: '1' },
        windowsHide: true,
        timeout: 60_000,
      })
      return { stdout, stderr, code: 0 }
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: typeof failure.code === 'number' ? failure.code : 1 }
    }
  }

  it('replay-shot on the demo dir: exit 0, reuses 4 image cards, reruns 6 shots + compose, writes nothing', async () => {
    const { readdir, stat } = await import('node:fs/promises')
    const workflowPath = path.join(demoDir, 'original.workflow.json')
    const attemptPath = path.join(demoDir, 'original.attempt.json')
    const before = { workflow: await readFile(workflowPath, 'utf8'), attempt: await readFile(attemptPath, 'utf8') }
    const beforeStat = (await stat(workflowPath)).mtimeMs
    const beforeFiles = (await readdir(demoDir)).sort()

    const result = await runTsx('replay-shot.ts', [demoDir])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('QA on recorded attempt: failed (40/100, 3 error(s)')
    // The demo's five succeeded shots all share the same resolved inputs, so they are reusable.
    // Only the failed shot, the compose that consumes it, and entries whose inputs differ rerun.
    expect(result.stdout).toContain('Reuse (9): charcard-1, charcard-2, charcard-3, ai-short-primary-image, video-shot-1, video-shot-2, video-shot-3, video-shot-4, video-shot-6')
    expect(result.stdout).toContain('Rerun (2): video-shot-5, compose-final')
    expect(result.stdout).toContain('Blocked (0): -')
    expect(result.stderr.trim()).toBe('')
    // Only the two input paths are echoed; no plan node leaks the absolute working directory.
    const pathLines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('Workflow:') || line.startsWith('Attempt:'))
    expect(pathLines).toEqual([
      `Workflow: ${workflowPath}`,
      `Attempt:  ${attemptPath}`,
    ])
    const planSection = result.stdout.slice(result.stdout.indexOf('QA on recorded attempt'))
    expect(planSection).not.toContain(workDir)
    expect(planSection).not.toContain(repoRoot)

    expect((await readdir(demoDir)).sort()).toEqual(beforeFiles)
    expect(await readFile(workflowPath, 'utf8')).toBe(before.workflow)
    expect(await readFile(attemptPath, 'utf8')).toBe(before.attempt)
    expect((await stat(workflowPath)).mtimeMs).toBe(beforeStat)
  })

  it('replay-shot is deterministic and supports --never', async () => {
    const first = await runTsx('replay-shot.ts', ['tmp-does-not-exist'])
    expect(first.code).toBe(2)
    const clean = path.join(workDir, 'clean')
    await mkdir(clean, { recursive: true })
    await writeFile(path.join(clean, 'original.workflow.json'), await readFile(path.join(demoDir, 'original.workflow.json'), 'utf8'))
    await writeFile(path.join(clean, 'original.attempt.json'), await readFile(path.join(demoDir, 'original.attempt.json'), 'utf8'))
    const one = await runTsx('replay-shot.ts', [clean])
    const two = await runTsx('replay-shot.ts', [clean])
    expect(one.code).toBe(0)
    expect(one.stdout).toBe(two.stdout)
    const never = await runTsx('replay-shot.ts', [clean, '--never'])
    expect(never.code).toBe(0)
    expect(never.stdout).toContain('policy never')
    expect(never.stdout).toContain('Reuse (0): -')
    expect(never.stdout).toContain('Rerun (11):')
  })

  it('replay-shot exits 1 for a blocked graph and 2 for unreadable attempt evidence', async () => {
    const blockedDir = path.join(workDir, 'blocked')
    await mkdir(blockedDir, { recursive: true })
    const stored = JSON.parse(await readFile(path.join(demoDir, 'original.workflow.json'), 'utf8')) as { payload: WorkflowCreatePayload }
    stored.payload.edges.push({ id: 'edge-ghost', sourceNodeId: 'ghost', targetNodeId: 'video-shot-1' })
    await writeFile(path.join(blockedDir, 'original.workflow.json'), JSON.stringify(stored))
    await writeFile(path.join(blockedDir, 'original.attempt.json'), await readFile(path.join(demoDir, 'original.attempt.json'), 'utf8'))
    const blocked = await runTsx('replay-shot.ts', [blockedDir])
    expect(blocked.code, blocked.stdout).toBe(1)
    expect(blocked.stdout).toContain('invalid-reference')
    expect(blocked.stdout).toContain('valid: false')

    const badAttemptDir = path.join(workDir, 'bad-attempt')
    await mkdir(badAttemptDir, { recursive: true })
    await writeFile(path.join(badAttemptDir, 'original.workflow.json'), await readFile(path.join(demoDir, 'original.workflow.json'), 'utf8'))
    await writeFile(path.join(badAttemptDir, 'original.attempt.json'), '{ not json')
    expect((await runTsx('replay-shot.ts', [badAttemptDir])).code).toBe(2)
    await writeFile(path.join(badAttemptDir, 'original.attempt.json'), '{"runId":"r","workflowId":"wf-0001"}')
    expect((await runTsx('replay-shot.ts', [badAttemptDir])).code).toBe(2)
  })

  it('qa-only defaults to static verification and only consults attempt history with --attempts', async () => {
    const portal = path.join(workDir, 'gate')
    const { cp } = await import('node:fs/promises')
    await mkdir(portal, { recursive: true })
    for (const name of ['original.workflow.json', 'reference_video.workflow.json', 'video_inspired.workflow.json', 'reference_fixed.workflow.json']) {
      await cp(path.join(demoDir, name), path.join(portal, name))
    }
    // Default: exactly what `npm run demo` wrote is gated statically (4/4 pass, exit 0).
    const demoRun = await runTsx('qa-only.ts', [demoDir])
    expect(demoRun.code, demoRun.stdout + demoRun.stderr).toBe(0)
    expect(demoRun.stdout).toContain('4/4 workflows passed the QA gate.')
    expect(demoRun.stdout).toContain('original.workflow.json')
    expect(demoRun.stdout).toContain('QA 90/100')
    expect(demoRun.stdout).toContain('[skipped: video-outputs, execution-status]')
    expect(demoRun.stdout).not.toContain('[attempt:')

    const staticRun = await runTsx('qa-only.ts', [portal])
    expect(staticRun.code, staticRun.stdout).toBe(0)
    expect(staticRun.stdout).toContain('4/4 workflows passed the QA gate.')
    expect(staticRun.stdout).toContain('[skipped: video-outputs, execution-status]')

    // A failed attempt file next to the workflow does NOT change the default result…
    await cp(path.join(demoDir, 'original.attempt.json'), path.join(portal, 'original.attempt.json'))
    const stillStatic = await runTsx('qa-only.ts', [portal])
    expect(stillStatic.code, stillStatic.stdout).toBe(0)
    expect(stillStatic.stdout).toContain('4/4 workflows passed the QA gate.')
    expect(stillStatic.stdout).not.toContain('[attempt:')

    // …but the explicit opt-in gates against the recorded attempt: the failed shot fails the gate.
    const runtimeRun = await runTsx('qa-only.ts', [portal, '--attempts'])
    expect(runtimeRun.code, runtimeRun.stdout).toBe(1)
    expect(runtimeRun.stdout).toContain('3/4 workflows passed the QA gate.')
    expect(runtimeRun.stdout).toContain('QA 40/100')
    expect(runtimeRun.stdout).toContain('video-output-missing (video-shot-5)')
    expect(runtimeRun.stdout).toContain('runtime-status-failed (video-shot-5)')
    expect(runtimeRun.stdout).toContain('compose-input-not-ready (video-shot-5)')
    expect(runtimeRun.stdout).toContain('[attempt: run-original-0001 on wf-0001]')
    // Workflows without an attempt file stay in static mode under the opt-in.
    expect(runtimeRun.stdout).toMatch(/✓ reference_fixed\.workflow\.json\s+wf-0004\s+QA 90\/100.*\[skipped: video-outputs, execution-status\]/)

    // An attempt file that exists but is unreadable is an error in attempt mode, never ignored.
    await writeFile(path.join(portal, 'original.attempt.json'), '{"nodes":{}}')
    const badRun = await runTsx('qa-only.ts', [portal, '--attempts'])
    expect(badRun.code).toBe(1)
    expect(badRun.stdout + badRun.stderr).toContain('unreadable attempt evidence')
    // In the default static mode the same unreadable file is not consulted at all.
    const defaultAfterBad = await runTsx('qa-only.ts', [portal])
    expect(defaultAfterBad.code, defaultAfterBad.stdout).toBe(0)
    expect(defaultAfterBad.stdout).toContain('4/4 workflows passed the QA gate.')

    // Unknown options are rejected rather than silently treated as a directory.
    const unknownOption = await runTsx('qa-only.ts', [portal, '--attempt'])
    expect(unknownOption.code).toBe(2)
    expect(unknownOption.stderr).toContain('Unknown option --attempt')
  })

  it('qa-only exits 1 for a workflow that fails the static gate and 2 for missing artifacts', async () => {
    const badDir = path.join(workDir, 'gate-bad')
    await mkdir(badDir, { recursive: true })
    const stored = JSON.parse(await readFile(path.join(demoDir, 'original.workflow.json'), 'utf8')) as { payload: WorkflowCreatePayload }
    const shot = stored.payload.nodes.find((node) => node.id === 'video-shot-5')
    expect(shot).toBeDefined()
    shot!.config.prompt = ''
    await writeFile(path.join(badDir, 'original.workflow.json'), JSON.stringify(stored))
    const bad = await runTsx('qa-only.ts', [badDir])
    expect(bad.code, bad.stdout).toBe(1)
    expect(bad.stdout).toContain('0/1 workflows passed the QA gate.')
    expect(bad.stdout).toContain('prompt-empty (video-shot-5)')

    const missing = await runTsx('qa-only.ts', [path.join(workDir, 'does-not-exist')])
    expect(missing.code).toBe(2)
  })
})
