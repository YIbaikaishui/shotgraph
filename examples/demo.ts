/**
 * Shotgraph offline demo — zero API keys, zero network, zero ffmpeg.
 *
 * Runs all four planning / creation paths through the real LangGraph state machines with the
 * deterministic mock ports from `shotgraph/testing`:
 *
 *   1. original         → plan() + createAndStart()        (generated character-card graph)
 *   2. reference_video  → plan() + createAndStart()        (video-edit graph with clipped segments)
 *   3. video_inspired   → plan() + createAndStart()        (frame extraction → characters → new story)
 *   4. reference_fixed  → createReferenceFixedAndStart()   (probe → segment → prompt → clip → graph)
 *
 * Then it verifies every workflow with `verifyStoryboardWorkflow`, demonstrates the bounded
 * `runQaReworkLoop` (injected failure → automatic repair → pass), and writes:
 *
 *   tmp/demo/<mode>.plan.json         schema-validated plan result (when the path plans)
 *   tmp/demo/<mode>.workflow.json     schema-validated stored workflow graph
 *   tmp/demo/<mode>.qa.json           schema-validated QA report
 *   tmp/demo/original.attempt.json    recorded failed attempt (video-shot-5) for replay planning
 *   tmp/demo/report.json              cross-mode summary (incl. post-rework attempt + zero-rerun plan)
 *   tmp/demo/storyboard-preview.html  self-contained storyboard + topology + QA report
 *
 * Run with: npm run demo
 */
import { realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  createShotgraphRunner,
  formatMs,
  carryForwardAttempt,
  planWorkflowRerun,
  qaReportSchema,
  recordNodeRetries,
  recordNodeRetry,
  resolveRecordedInputs,
  runQaReworkLoop,
  shortDramaPlanResultSchema,
  storedWorkflowSchema,
  verifyStoryboardWorkflow,
  type MediaPort,
  type QaAttempt,
  type QaNodeRuntime,
  type QaRerunPlan,
  type QaReport,
  type QaReworkLoopResult,
  type ShortDramaCreateInput,
  type ShortDramaPlanResult,
  type ShotgraphRunner,
  type StoredWorkflow,
  type StoryboardShot,
  type WorkflowCreatePayload,
  type WorkflowNode,
} from '../src/index'
import { JsonFileExporter, createMockPorts, type InMemoryWorkflowStore } from '../src/testing'

export const DEMO_PACKAGE_VERSION = '0.2.0'
export const DEMO_USER_ID = 'demo-user'

const DEMO_STORY_ORIGINAL = '林小满在夜里的大学宿舍楼门口等陈学长，两人因为一封旧信重逢又起争执，最后老板娘拿着水电费单推门打断，两人相视而笑。'
const DEMO_STORY_REFERENCE = '保留原片的夜景与镜头节奏，把主角替换为林小满和陈学长的重逢争执。'
const DEMO_STORY_INSPIRED = '用原片角色拍一个全新的夜晚重逢故事：三人从尴尬重逢到在天台下定决心。'
const DEMO_STORY_FIXED = '保留原片的运镜节奏和停顿感，把主角换成雨夜重逢的林小满与陈学长。'

const DEMO_REFERENCE_VIDEO_URL = 'mock://video/night-campus?durationMs=16000&aspectRatio=9:16'
const DEMO_INSPIRED_VIDEO_URL = 'mock://video/inspired-source?durationMs=20000&aspectRatio=9:16'
const DEMO_FIXED_VIDEO_URL = 'mock://video/fixed-source?durationMs=14000&aspectRatio=9:16'

const DEMO_REFERENCE_WINDOW = { startMs: 0, durationMs: 12_000 } as const

export type DemoMode = 'original' | 'reference_video' | 'video_inspired' | 'reference_fixed'

export const DEMO_MODE_LABELS: Record<DemoMode, string> = {
  original: 'Original story',
  reference_video: 'Reference video edit',
  video_inspired: 'Video-inspired new story',
  reference_fixed: 'Reference-fixed template',
}

export interface QaCandidate {
  payload: WorkflowCreatePayload
  runtime: Record<string, QaNodeRuntime>
}

const EXECUTABLE_TYPES = new Set(['image', 'video', 'audio', 'compose'])

export interface DemoPathResult {
  mode: DemoMode
  label: string
  plan?: ShortDramaPlanResult
  stored: StoredWorkflow
  runtime: Record<string, QaNodeRuntime>
  qa: QaReport
  /** One lightweight inline SVG placeholder frame per shot. */
  previewFrames: string[]
  /** `@图片N...` tokens found in each shot's video-node prompt. */
  tokensByShot: string[][]
}

export interface DemoReworkSummary {
  sourceMode: DemoMode
  workflowId: string
  injectedDefect: string
  maxRounds: number
  result: QaReworkLoopResult<QaCandidate>
  /** Nodes the planner selected for each rework round (the host executed only these). */
  plannedReruns: string[][]
  /** The recorded failed attempt (attempt 1, original video-shot-5 failed; also written as *.attempt.json). */
  attempt: QaAttempt
  /**
   * The same attempt (attemptNumber 1) after the host executed the planned reruns in place:
   * untouched nodes keep their recorded fingerprint/artifact/inputs verbatim, the rerun nodes
   * (video-shot-5, compose-final) carry their new succeeded evidence.
   */
  repairedAttempt: QaAttempt
  /** Re-planning the unchanged workflow against `repairedAttempt` with the passing QA report. */
  postReworkPlan: QaRerunPlan
}

export interface DemoReport {
  packageVersion: string
  modes: DemoPathResult[]
  rework: DemoReworkSummary
  outputDir: string
  files: Record<string, string>
  durationMs: number
}

export interface RunDemoOptions {
  /** Directory that receives JSON artifacts and the HTML preview. Defaults to `<repo>/tmp/demo`. */
  outputDir?: string
  /** Set false to skip writing files (useful in tests). Defaults to true. */
  persist?: boolean
}

function resolveDefaultOutputDir(): string {
  return fileURLToPath(new URL('../tmp/demo', import.meta.url))
}

/** Deterministic execution simulator: produces a succeeded runtime entry for every executable node. */
export async function simulateExecution(
  payload: WorkflowCreatePayload,
  media: MediaPort,
): Promise<Record<string, QaNodeRuntime>> {
  return simulateAttempt(payload, media, 1)
}

/**
 * Deterministic attempt simulator. The same artifact URLs it returns are what the rework loop
 * records as evidence; there is no clock or randomness, so re-running it is reproducible offline.
 */
export async function simulateAttempt(
  payload: WorkflowCreatePayload,
  media: MediaPort,
  attemptNumber: number,
): Promise<Record<string, QaNodeRuntime>> {
  const runtime: Record<string, QaNodeRuntime> = {}
  const runSuffix = `attempt-${attemptNumber}`

  for (const node of payload.nodes) {
    if (node.type === 'video') {
      const durationMs = Math.max(1, Math.round((node.config.duration ?? 5) * 1000))
      const source = node.config.sourceVideoUrl?.trim() || `mock://render/${node.id}?durationMs=${durationMs}`
      const [clip] = await media.clipSegments(source, [
        { sourceVideoUrl: source, startMs: 0, endMs: durationMs },
      ])
      runtime[node.id] = {
        status: 'succeeded',
        outputUrl: `${clip?.clipUrl ?? `mock://clips/${node.id}.mp4`}?run=${runSuffix}`,
      }
    } else if (node.type === 'image') {
      const [frame] = await media.extractFrameAtTimestamps(`mock://render/${node.id}`, [0])
      runtime[node.id] = {
        status: 'succeeded',
        outputUrl: `${frame ?? `mock://images/${node.id}.svg`}?run=${runSuffix}`,
      }
    } else if (node.type === 'audio') {
      const audioUrl = `mock://audio/${node.id}.mp3?run=${runSuffix}`
      runtime[node.id] = {
        status: 'succeeded',
        outputUrl: audioUrl,
        outputs: { audio_url: audioUrl },
      }
    } else if (node.type === 'compose') {
      runtime[node.id] = {
        status: 'succeeded',
        outputUrl: `mock://exports/${node.id}-${runSuffix}.mp4`,
      }
    }
  }

  return runtime
}

export { carryForwardAttempt }

/**
 * Records a first execution of the whole workflow as an attempt: every node is recorded with
 * `recordNodeRetry` at this attempt number, and each node's resolved `inputs` are read back
 * from the recorded runtime itself.
 */
function recordFullAttempt(
  payload: WorkflowCreatePayload,
  workflowId: string,
  attemptNumber: number,
  runId: string,
  runtime: Record<string, QaNodeRuntime>,
): QaAttempt {
  const payloadWithId = { ...payload, id: workflowId }
  const nodes: QaAttempt['nodes'] = {}
  for (const [nodeId, entry] of Object.entries(runtime)) {
    nodes[nodeId] = recordNodeRetry(payloadWithId, { nodeId, attemptNumber, runtime: entry }).evidence
  }
  const inputs = resolveRecordedInputs(payloadWithId, nodes)
  for (const nodeId of Object.keys(nodes)) {
    if (inputs[nodeId]) nodes[nodeId] = { ...nodes[nodeId]!, inputs: inputs[nodeId] }
  }
  return { runId, workflowId, attemptNumber, nodes }
}

function buildInputFromPlan(
  plan: ShortDramaPlanResult,
  story: string,
  overrides: Partial<ShortDramaCreateInput>,
): ShortDramaCreateInput {
  return {
    userId: DEMO_USER_ID,
    title: plan.title,
    story,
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
    ...overrides,
  }
}

async function runOriginalPath(runner: ShotgraphRunner, store: InMemoryWorkflowStore, media: MediaPort): Promise<DemoPathResult> {
  const plan = await runner.plan({
    userId: DEMO_USER_ID,
    story: DEMO_STORY_ORIGINAL,
    targetDuration: 60,
    aspectRatio: '9:16',
  })
  const started = await runner.createAndStart(buildInputFromPlan(plan, DEMO_STORY_ORIGINAL, {}))
  return finishPath('original', plan, started, store, media)
}

async function runReferenceVideoPath(runner: ShotgraphRunner, store: InMemoryWorkflowStore, media: MediaPort): Promise<DemoPathResult> {
  const plan = await runner.plan({
    userId: DEMO_USER_ID,
    story: DEMO_STORY_REFERENCE,
    targetDuration: 60,
    aspectRatio: '9:16',
    referenceVideoUrl: DEMO_REFERENCE_VIDEO_URL,
    selectedWindowStartMs: DEMO_REFERENCE_WINDOW.startMs,
    selectedWindowDurationMs: DEMO_REFERENCE_WINDOW.durationMs,
    replaceIntent: DEMO_STORY_REFERENCE,
    creationIntent: 'adapt_video',
  })
  const started = await runner.createAndStart(buildInputFromPlan(plan, DEMO_STORY_REFERENCE, {
    referenceVideoUrl: DEMO_REFERENCE_VIDEO_URL,
    selectedWindowStartMs: DEMO_REFERENCE_WINDOW.startMs,
    selectedWindowDurationMs: DEMO_REFERENCE_WINDOW.durationMs,
    referenceAnalysis: plan.referenceAnalysis,
    keepRules: plan.keepRules,
    replaceIntent: plan.replaceIntent,
    creationIntent: 'adapt_video',
  }))
  return finishPath('reference_video', plan, started, store, media)
}

async function runVideoInspiredPath(runner: ShotgraphRunner, store: InMemoryWorkflowStore, media: MediaPort): Promise<DemoPathResult> {
  const plan = await runner.plan({
    userId: DEMO_USER_ID,
    story: DEMO_STORY_INSPIRED,
    targetDuration: 60,
    aspectRatio: '9:16',
    referenceVideoUrl: DEMO_INSPIRED_VIDEO_URL,
    creationIntent: 'new_story_with_characters',
    selectedImageModel: 'mock-image-v1',
  })
  const started = await runner.createAndStart(buildInputFromPlan(plan, DEMO_STORY_INSPIRED, {
    selectedImageModel: 'mock-image-v1',
    creationIntent: 'new_story_with_characters',
  }))
  return finishPath('video_inspired', plan, started, store, media)
}

async function runReferenceFixedPath(runner: ShotgraphRunner, store: InMemoryWorkflowStore, media: MediaPort): Promise<DemoPathResult> {
  const started = await runner.createReferenceFixedAndStart({
    userId: DEMO_USER_ID,
    story: DEMO_STORY_FIXED,
    referenceVideoUrl: DEMO_FIXED_VIDEO_URL,
    selectedModel: 'mock-video-pro',
    preferredVideoResolution: '1080p',
    selectedWindowStartMs: 0,
    selectedWindowDurationMs: 14_000,
  })
  return finishPath('reference_fixed', undefined, started, store, media)
}

async function finishPath(
  mode: DemoMode,
  plan: ShortDramaPlanResult | undefined,
  started: { id: string },
  store: InMemoryWorkflowStore,
  media: MediaPort,
): Promise<DemoPathResult> {
  const stored = await store.get(started.id)
  if (!stored) {
    throw new Error(`Workflow ${started.id} was not persisted by the workflow store`)
  }
  const payload = stored.payload
  const runtime = await simulateExecution(payload, media)
  const qa = verifyStoryboardWorkflow({ ...payload, runtime })

  const videoNodeByShotId = new Map<string, WorkflowNode>()
  for (const shot of payload.shots) {
    const linkedId = shot.linkedNodeIds[0]
    const node = linkedId ? payload.nodes.find((candidate) => candidate.id === linkedId) : undefined
    if (node) {
      videoNodeByShotId.set(shot.id, node)
    }
  }

  const previewFrames: string[] = []
  const tokensByShot: string[][] = []
  for (const [index, shot] of payload.shots.entries()) {
    const [frame] = await media.extractFrameAtTimestamps(`mock://preview/${stored.id}/${shot.id}`, [index * 1000])
    previewFrames.push(frame ?? '')
    const prompt = videoNodeByShotId.get(shot.id)?.config.prompt ?? ''
    tokensByShot.push([...prompt.matchAll(/@图片\d+[^\s，。；、,.!?！？:：@（）()]+/gu)].map((match) => match[0]))
  }

  return { mode, label: DEMO_MODE_LABELS[mode], plan, stored, runtime, qa, previewFrames, tokensByShot }
}

// ---------------------------------------------------------------------------
// Demo orchestration
// ---------------------------------------------------------------------------

export async function runDemo(options: RunDemoOptions = {}): Promise<DemoReport> {
  const startedAt = performance.now()
  const outputDir = options.outputDir ?? resolveDefaultOutputDir()
  const persist = options.persist ?? true

  const ports = createMockPorts()
  const runner = createShotgraphRunner(ports)
  const { workflow: store, media } = ports

  const original = await runOriginalPath(runner, store, media)
  const referenceVideo = await runReferenceVideoPath(runner, store, media)
  const videoInspired = await runVideoInspiredPath(runner, store, media)
  const referenceFixed = await runReferenceFixedPath(runner, store, media)
  const modes = [original, referenceVideo, videoInspired, referenceFixed]

  for (const result of modes) {
    if (!result.qa.passed) {
      const detail = result.qa.issues
        .filter((issue) => issue.severity === 'error')
        .map((issue) => `${issue.code}: ${issue.message}`)
        .join('; ')
      throw new Error(`Demo path ${result.mode} failed QA: ${detail}`)
    }
  }

  const videosInOriginal = original.stored.payload.nodes.filter((node) => node.type === 'video')
  const doomedNode = videosInOriginal.at(-2) ?? videosInOriginal[0]
  if (!doomedNode) {
    throw new Error('Original workflow has no video node to break')
  }
  const injectedDefect = `video node ${doomedNode.id} is marked failed and has no output`
  // First hand-off evidence: the host records every node's successful outputs plus the
  // fingerprint of the inputs that produced them — before the defect is injected and before any
  // prompt is edited. This record is what the replay planner later compares against; it is never
  // reconstructed from new config.
  const originalEvidence = await simulateAttempt(original.stored.payload, media, 1)
  const failedRuntime: Record<string, QaNodeRuntime> = {
    ...originalEvidence,
    [doomedNode.id]: { status: 'failed', error: 'mock render timeout' },
  }
  const failedAttempt = recordFullAttempt(original.stored.payload, original.stored.id, 1, 'run-original-0001', failedRuntime)

  // Bounded rework loop: inject the failed shot into the original workflow's runtime, let QA
  // catch it (missing output + failed status + compose input not ready), repair it, and prove QA
  // passes on the next round. The rework callback is the host: it asks the planner which nodes
  // need to run again instead of using a canned list, then executes only plan.rerun and writes
  // back new evidence for those nodes only.
  const brokenRuntime: Record<string, QaNodeRuntime> = {
    ...original.runtime,
    [doomedNode.id]: { status: 'failed', error: 'mock render timeout' },
  }
  const maxRounds = 2
  const plannedReruns: string[][] = []
  // The working record the planner is asked about. It starts as the recorded failed attempt and
  // is replaced in place by `carryForwardAttempt` each time the host applies a plan.
  let attempt: QaAttempt = failedAttempt

  const reworkResult = await runQaReworkLoop<QaCandidate>({
    initial: { payload: original.stored.payload, runtime: brokenRuntime },
    maxRounds,
    verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
    rework: async (candidate, report) => {
      // The host asks the planner which nodes must run again instead of using a canned list.
      const plan = planWorkflowRerun(
        { ...candidate.payload, id: original.stored.id },
        attempt,
        report,
      )
      if (!plan.valid || plan.blocked.length > 0) {
        throw new Error(`Rerun plan is blocked: ${plan.blockers.map((entry) => entry.code).join('; ')}`)
      }
      plannedReruns.push(plan.rerun)
      // The host executes only plan.rerun. This is an in-place retry of attempt 1 (not a new
      // workflow attempt): reused nodes keep their recorded runtime entries and URLs, and the
      // re-executed nodes are recorded with this same attemptNumber and the artifacts they
      // actually consumed. `carryForwardAttempt` keeps every untouched node's record verbatim.
      const executed = await simulateAttempt(candidate.payload, media, attempt.attemptNumber ?? 1)
      const nextRuntime: Record<string, QaNodeRuntime> = { ...candidate.runtime }
      for (const nodeId of plan.rerun) {
        nextRuntime[nodeId] = executed[nodeId] ?? {
          status: 'succeeded',
          outputUrl: `mock://exports/${nodeId}-rework-${plannedReruns.length}.mp4`,
        }
      }
      const payloadWithId = { ...candidate.payload, id: original.stored.id }
      const appliedRetry = recordNodeRetries(payloadWithId, attempt, plan.rerun, nextRuntime)
      attempt = carryForwardAttempt(attempt, appliedRetry)
      return { ...candidate, runtime: nextRuntime }
    },
  })

  if (!reworkResult.passed) {
    throw new Error(`Demo rework loop did not converge: ${reworkResult.stoppedReason}`)
  }
  // Post-rework evidence: the same attempt after the host applied the plan. Only nodes the plan
  // re-executed (and that the host actually recorded) contribute new evidence; nothing else is
  // touched or backfilled.
  const repairedAttempt = attempt
  for (const node of original.stored.payload.nodes) {
    if (!EXECUTABLE_TYPES.has(node.type)) continue
    const entry = repairedAttempt.nodes[node.id]
    if (!entry) {
      throw new Error(`Repaired attempt evidence is missing node ${node.id}`)
    }
    if (entry.status !== 'succeeded') {
      throw new Error(`Repaired attempt evidence for node ${node.id} is not succeeded (${entry.status})`)
    }
  }
  // Re-plan the repaired workflow with zero edits: the planner sees the passing report and the
  // post-rework attempt. Unchanged nodes must be reused and nothing may rerun.
  const postReworkPlan = planWorkflowRerun(
    { ...original.stored.payload, id: original.stored.id },
    repairedAttempt,
    reworkResult.finalReport,
  )
  const rework: DemoReworkSummary = {
    sourceMode: 'original',
    workflowId: original.stored.id,
    injectedDefect,
    maxRounds,
    result: reworkResult,
    plannedReruns,
    attempt: failedAttempt,
    repairedAttempt,
    postReworkPlan,
  }

  const files: Record<string, string> = {}
  const exporter = new JsonFileExporter({ outputDir })
  if (persist) {
    await mkdir(outputDir, { recursive: true })
  }

  const writeJson = async (name: string, data: unknown): Promise<void> => {
    files[name] = name
    if (persist) {
      await exporter.exportJson(name, data)
    }
  }

  const modeSummaries: Array<Record<string, unknown>> = []
  for (const result of modes) {
    const validatedWorkflow = storedWorkflowSchema.parse(result.stored)
    const validatedQa = qaReportSchema.parse(result.qa)
    if (result.plan) {
      await writeJson(`${result.mode}.plan.json`, shortDramaPlanResultSchema.parse(result.plan))
    }
    await writeJson(`${result.mode}.workflow.json`, validatedWorkflow)
    await writeJson(`${result.mode}.qa.json`, validatedQa)
    modeSummaries.push({
      mode: result.mode,
      label: result.label,
      workflowId: result.stored.id,
      title: result.stored.title,
      workflowMode: result.stored.payload.project.workflowMode ?? 'ai_short',
      nodeCount: result.stored.payload.nodes.length,
      edgeCount: result.stored.payload.edges.length,
      shotCount: result.stored.payload.shots.length,
      passed: validatedQa.passed,
      score: validatedQa.score,
      errors: validatedQa.stats.errors,
      warnings: validatedQa.stats.warnings,
    })
  }

  // Recorded evidence for the original workflow's first attempt (failed video-shot-5). Written
  // after the workflow/QA files, unchanged by later planning; replay-shot.ts reads it back offline.
  await writeJson(`${rework.sourceMode}.attempt.json`, rework.attempt)

  const html = renderStoryboardPreviewHtml({
    packageVersion: DEMO_PACKAGE_VERSION,
    modes,
    rework,
    outputDir,
    files,
    durationMs: 0,
  })
  if (persist) {
    await writeFile(path.join(outputDir, 'storyboard-preview.html'), html, 'utf8')
  }
  files['storyboard-preview.html'] = 'storyboard-preview.html'

  const reportJson = {
    package: 'shotgraph',
    version: DEMO_PACKAGE_VERSION,
    offline: true,
    modes: modeSummaries,
    rework: {
      sourceMode: rework.sourceMode,
      workflowId: rework.workflowId,
      injectedDefect: rework.injectedDefect,
      maxRounds: rework.maxRounds,
      passed: reworkResult.passed,
      stoppedReason: reworkResult.stoppedReason,
      reworkAttempts: reworkResult.reworkAttempts,
      plannedReruns: rework.plannedReruns,
      attemptFile: `${rework.sourceMode}.attempt.json`,
      repairedAttempt: {
        runId: rework.repairedAttempt.runId,
        workflowId: rework.repairedAttempt.workflowId,
        attemptNumber: rework.repairedAttempt.attemptNumber,
        rerunNodes: rework.plannedReruns.flat(),
      },
      postReworkPlan: {
        valid: rework.postReworkPlan.valid,
        reuseCount: rework.postReworkPlan.counts.reuse,
        rerunCount: rework.postReworkPlan.counts.rerun,
        reuse: rework.postReworkPlan.reuse,
        rerun: rework.postReworkPlan.rerun,
      },
      rounds: reworkResult.history.map((entry) => ({
        round: entry.round,
        passed: entry.report.passed,
        score: entry.report.score,
        errors: entry.report.stats.errors,
        warnings: entry.report.stats.warnings,
        reworkTriggered: entry.reworkTriggered,
        issueCodes: entry.report.issues.map((issue) => issue.code),
      })),
    },
    files: [...Object.keys(files).sort(), 'report.json'],
  }
  if (persist) {
    await exporter.exportJson('report.json', reportJson)
  }

  return {
    packageVersion: DEMO_PACKAGE_VERSION,
    modes,
    rework,
    outputDir,
    files,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  }
}

// ---------------------------------------------------------------------------
// Self-contained HTML preview
// ---------------------------------------------------------------------------

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function nodeColor(type: string): string {
  switch (type) {
    case 'video': return '#4f46e5'
    case 'image': return '#0891b2'
    case 'audio': return '#d97706'
    case 'compose': return '#059669'
    default: return '#64748b'
  }
}

function nodeLayer(type: string): number {
  if (type === 'video') return 1
  if (type === 'compose') return 2
  return 0
}

function renderTopologySvg(payload: WorkflowCreatePayload, idPrefix: string): string {
  const width = 1120
  const boxW = 126
  const boxH = 44
  const gapX = 16
  const rowGap = 112
  const padY = 16
  const rows: WorkflowNode[][] = [[], [], []]
  for (const node of payload.nodes) {
    rows[nodeLayer(node.type)]!.push(node)
  }

  const positions = new Map<string, { x: number; y: number }>()
  rows.forEach((rowNodes, layerIndex) => {
    const total = rowNodes.length * boxW + Math.max(0, rowNodes.length - 1) * gapX
    const startX = Math.max(24, (width - total) / 2)
    rowNodes.forEach((node, index) => {
      positions.set(node.id, { x: startX + index * (boxW + gapX), y: padY + layerIndex * rowGap })
    })
  })
  const height = padY * 2 + 2 * rowGap + boxH + 4
  const markerId = `arrow-${idPrefix}`

  const edgePaths = payload.edges.map((edge) => {
    const from = positions.get(edge.sourceNodeId)
    const to = positions.get(edge.targetNodeId)
    if (!from || !to) return ''
    const x1 = from.x + boxW / 2
    const y1 = from.y + boxH
    const x2 = to.x + boxW / 2
    const y2 = to.y
    const midY = from.y === to.y ? y1 + 20 : (y1 + y2) / 2
    return `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="#94a3b8" stroke-width="1.4" stroke-opacity="0.75" marker-end="url(#${markerId})"/>`
  }).join('')

  const boxes = payload.nodes.map((node) => {
    const pos = positions.get(node.id)
    if (!pos) return ''
    const color = nodeColor(node.type)
    return [
      `<g class="topo-node">`,
      `<rect x="${pos.x.toFixed(1)}" y="${pos.y.toFixed(1)}" width="${boxW}" height="${boxH}" rx="10" fill="${color}"/>`,
      `<text x="${(pos.x + boxW / 2).toFixed(1)}" y="${(pos.y + 15).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="8" fill="#ffffff" fill-opacity="0.82" letter-spacing="0.8">${escapeHtml(node.type.toUpperCase())}</text>`,
      `<text x="${(pos.x + boxW / 2).toFixed(1)}" y="${(pos.y + 31).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="11.5" font-weight="600" fill="#ffffff">${escapeHtml(truncate(node.id, 17))}</text>`,
      `</g>`,
    ].join('')
  }).join('')

  return [
    `<svg class="topology-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Node topology for ${escapeHtml(payload.title)}" xmlns="http://www.w3.org/2000/svg">`,
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#64748b"/></marker></defs>`,
    edgePaths,
    boxes,
    `</svg>`,
  ].join('')
}

function renderIssue(issue: QaReport['issues'][number]): string {
  return [
    `<li class="issue ${issue.severity}">`,
    `<div class="issue-top"><span class="sev">${escapeHtml(issue.severity)}</span><code>${escapeHtml(issue.code)}</code>${issue.nodeId ? `<span class="node-ref">${escapeHtml(issue.nodeId)}</span>` : ''}</div>`,
    `<p class="issue-msg">${escapeHtml(issue.message)}</p>`,
    `<p class="issue-fix"><span aria-hidden="true">→</span> ${escapeHtml(issue.suggestion)}</p>`,
    `</li>`,
  ].join('')
}

function renderQaPanel(qa: QaReport): string {
  const rules = qa.rules.map((rule) => {
    const statusClass = rule.skipped ? 'skipped' : rule.passed ? 'ok' : 'bad'
    const icon = rule.skipped ? '–' : rule.passed ? '✓' : '✗'
    const counts = rule.errors + rule.warnings > 0
      ? `${rule.errors} error${rule.errors === 1 ? '' : 's'} · ${rule.warnings} warning${rule.warnings === 1 ? '' : 's'}`
      : 'clean'
    return [
      `<div class="rule ${statusClass}">`,
      `<div class="rule-head"><span class="rule-icon" aria-hidden="true">${icon}</span><span class="rule-title">${escapeHtml(rule.title)}</span><code>${escapeHtml(rule.ruleId)}</code><span class="rule-counts">${escapeHtml(counts)}</span></div>`,
      rule.issues.length > 0 ? `<ul class="issues">${rule.issues.map(renderIssue).join('')}</ul>` : '',
      `</div>`,
    ].join('')
  }).join('')

  return [
    `<div class="qa-panel">`,
    `<div class="qa-head">`,
    `<span class="badge ${qa.passed ? 'pass' : 'fail'}">${qa.passed ? 'QA PASSED' : 'QA FAILED'}</span>`,
    `<span class="score-num">${qa.score}<small>/100</small></span>`,
    `<div class="score-bar" role="presentation"><span style="width:${Math.max(0, Math.min(100, qa.score))}%"></span></div>`,
    `<span class="muted">${qa.stats.errors} error${qa.stats.errors === 1 ? '' : 's'} · ${qa.stats.warnings} warning${qa.stats.warnings === 1 ? '' : 's'} · ${qa.stats.videoNodes} video · ${qa.stats.imageNodes} image · ${qa.stats.audioNodes} audio · ${qa.stats.composeNodes} compose</span>`,
    `</div>`,
    `<div class="rules">${rules}</div>`,
    `</div>`,
  ].join('')
}

function renderShotCard(
  result: DemoPathResult,
  shot: StoryboardShot,
  index: number,
): string {
  const payload = result.stored.payload
  const characterNames = new Map(payload.characters.map((character) => [character.id, character.name]))
  const videoNode = shot.linkedNodeIds[0]
    ? payload.nodes.find((node) => node.id === shot.linkedNodeIds[0] && node.type === 'video')
    : undefined
  const imageNode = payload.nodes.find((node) => node.id === `image-shot-${index + 1}`)
  const audioNode = payload.nodes.find((node) => node.id === `audio-shot-${index + 1}`)
  const frame = result.previewFrames[index] ?? ''
  const tokens = result.tokensByShot[index] ?? []

  const castChips = shot.characterIds.length > 0
    ? shot.characterIds.map((id) => `<span class="chip cast">${escapeHtml(characterNames.get(id) ?? id)}</span>`).join('')
    : '<span class="chip muted-chip">no cast</span>'

  const tokenChips = tokens.length > 0
    ? tokens.map((token) => `<span class="chip token">${escapeHtml(token)}</span>`).join('')
    : '<span class="chip muted-chip">no @图片N tokens</span>'

  const segmentLine = shot.referenceSegment
    ? `<div class="meta-line"><span class="k">source window</span><span class="v">${escapeHtml(formatMs(shot.referenceSegment.startMs))} – ${escapeHtml(formatMs(shot.referenceSegment.endMs))}</span></div>
       <div class="meta-line"><span class="k">clip</span><span class="v mono">${escapeHtml(truncate(shot.referenceSegment.clipUrl ?? 'pending clip', 42))}</span></div>`
    : ''

  const prompt = videoNode?.config.prompt?.trim() || shot.promptDraft
  const config = videoNode?.config
  const refCount = config?.image_urls?.length ?? 0

  return [
    `<article class="shot-card">`,
    `<div class="shot-top"><span class="shot-index">${String(index + 1).padStart(2, '0')}</span><h4>${escapeHtml(shot.title)}</h4><span class="chip duration">${escapeHtml(shot.duration)}s</span></div>`,
    `<img class="thumb" src="${escapeHtml(frame)}" alt="Placeholder frame for ${escapeHtml(shot.title)}" loading="lazy">`,
    `<div class="meta-grid">`,
    `<div class="meta-line"><span class="k">beat</span><span class="v">${escapeHtml(shot.beatType)}${shot.emotion ? ` · ${escapeHtml(shot.emotion)}` : ''}</span></div>`,
    `<div class="meta-line"><span class="k">scene</span><span class="v">${escapeHtml(shot.scene)}</span></div>`,
    `<div class="meta-line"><span class="k">action</span><span class="v">${escapeHtml(shot.action)}</span></div>`,
    shot.camera ? `<div class="meta-line"><span class="k">camera</span><span class="v">${escapeHtml(shot.camera)}</span></div>` : '',
    shot.dialogue ? `<div class="meta-line"><span class="k">dialogue</span><span class="v">“${escapeHtml(shot.dialogue)}”</span></div>` : '',
    segmentLine,
    `</div>`,
    `<div class="chip-row"><span class="chip-label">cast</span>${castChips}</div>`,
    `<div class="chip-row"><span class="chip-label">tokens</span>${tokenChips}</div>`,
    `<div class="meta-grid tight">`,
    imageNode ? `<div class="meta-line"><span class="k">image</span><span class="v mono">${escapeHtml(imageNode.id)}${imageNode.config.model ? ` · ${escapeHtml(imageNode.config.model)}` : ''}${imageNode.config.image_urls?.length ? ` · portraits ${imageNode.config.image_urls.length}` : ''}</span></div>` : '',
    videoNode ? `<div class="meta-line"><span class="k">video</span><span class="v mono">${escapeHtml(videoNode.id)} · ${escapeHtml(config?.mode ?? 'n/a')} · refs ${refCount}${config?.model ? ` · ${escapeHtml(config.model)}` : ''}</span></div>` : '',
    audioNode ? `<div class="meta-line"><span class="k">audio</span><span class="v mono">${escapeHtml(audioNode.id)} · TTS</span></div>` : '',
    `</div>`,
    `<details class="prompt"><summary>Prompt used for this shot</summary><pre>${escapeHtml(prompt)}</pre></details>`,
    `</article>`,
  ].join('')
}

function renderModeSection(result: DemoPathResult, index: number): string {
  const payload = result.stored.payload
  const project = payload.project
  const shotsHtml = payload.shots.map((shot, shotIndex) => renderShotCard(result, shot, shotIndex)).join('')
  const edgesHtml = payload.edges
    .map((edge) => `<li><code>${escapeHtml(edge.sourceNodeId)}</code><span aria-hidden="true"> → </span><code>${escapeHtml(edge.targetNodeId)}</code></li>`)
    .join('')
  const plan = result.plan
  const planBlock = plan
    ? `<div class="plan-line"><span class="chip">plan</span><span class="muted">${escapeHtml(plan.summary)}</span></div>`
    : '<div class="plan-line"><span class="chip">no plan step</span><span class="muted">Reference-fixed inputs are explicit: story + model + window are segmented deterministically.</span></div>'

  return [
    `<section class="mode" id="mode-${escapeHtml(result.mode)}">`,
    `<div class="mode-head">`,
    `<div><div class="eyebrow">Path ${index + 1} / 4</div><h2>${escapeHtml(result.label)}</h2><p class="mode-title">${escapeHtml(result.stored.title)}</p></div>`,
    `<div class="mode-badges"><span class="badge ${result.qa.passed ? 'pass' : 'fail'}">QA ${result.qa.score}/100</span><span class="badge dark">${escapeHtml(project.workflowMode ?? 'ai_short')}</span><span class="badge dark">${escapeHtml(String(project.aspectRatio))}</span><span class="badge dark">${escapeHtml(String(project.targetDuration))}s target</span><span class="badge dark">${escapeHtml(result.stored.id)}</span></div>`,
    `</div>`,
    planBlock,
    `<div class="stat-row">`,
    `<div class="stat"><span class="num">${payload.nodes.length}</span><span class="lbl">nodes</span></div>`,
    `<div class="stat"><span class="num">${payload.edges.length}</span><span class="lbl">edges</span></div>`,
    `<div class="stat"><span class="num">${payload.shots.length}</span><span class="lbl">shots</span></div>`,
    `<div class="stat"><span class="num">${payload.characters.length}</span><span class="lbl">characters</span></div>`,
    `<div class="stat"><span class="num">${payload.nodes.filter((node) => node.type === 'video').length}</span><span class="lbl">video nodes</span></div>`,
    `<div class="stat"><span class="num">${Object.keys(result.runtime).length}</span><span class="lbl">simulated outputs</span></div>`,
    `</div>`,
    `<h3 class="sub">Storyboard cards</h3>`,
    `<div class="shots">${shotsHtml}</div>`,
    `<h3 class="sub">Node topology</h3>`,
    `<div class="topology">${renderTopologySvg(payload, result.mode)}</div>`,
    `<div class="legend"><span><i style="background:${nodeColor('image')}"></i>image</span><span><i style="background:${nodeColor('audio')}"></i>audio</span><span><i style="background:${nodeColor('video')}"></i>video</span><span><i style="background:${nodeColor('compose')}"></i>compose</span><span class="muted">Edges flow top → bottom: generative sources → video shots → final compose.</span></div>`,
    `<details class="edges"><summary>Edges (${payload.edges.length})</summary><ul>${edgesHtml}</ul></details>`,
    `<h3 class="sub">Deterministic QA gate</h3>`,
    renderQaPanel(result.qa),
    `</section>`,
  ].join('')
}

function renderReworkSection(rework: DemoReworkSummary): string {
  const entries = rework.result.history.map((entry, index) => {
    const report = entry.report
    const failedIssues = report.issues.filter((issue) => issue.severity === 'error')
    const arrow = index < rework.result.history.length - 1
      ? `<div class="rework-arrow" aria-hidden="true">${entry.reworkTriggered ? 'rework ↻' : 'next'} →</div>`
      : ''
    return [
      `<div class="rework-round ${report.passed ? 'pass' : 'fail'}">`,
      `<div class="rework-round-head"><span class="round-num">Round ${entry.round}</span><span class="badge ${report.passed ? 'pass' : 'fail'}">${report.passed ? 'PASSED' : 'FAILED'}</span><span class="score-num small">${report.score}<small>/100</small></span></div>`,
      `<p class="muted">${report.stats.errors} error${report.stats.errors === 1 ? '' : 's'} · ${report.stats.warnings} warning${report.stats.warnings === 1 ? '' : 's'}</p>`,
      failedIssues.length > 0 ? `<ul class="issues">${failedIssues.map(renderIssue).join('')}</ul>` : '<p class="ok-note">All five hard gates are clean — this candidate can be composed.</p>',
      entry.reworkTriggered ? `<p class="rework-note">↻ Automatic rework attempt ${entry.round + 1} started from this report.</p>` : '',
      `</div>`,
      arrow,
    ].join('')
  }).join('')

  const first = rework.result.history[0]
  const last = rework.result.history.at(-1)

  return [
    `<section class="rework" id="rework">`,
    `<div class="eyebrow">Bounded repair loop</div>`,
    `<h2>QA catches a failure → rework fixes it → QA passes</h2>`,
    `<p class="lede">Injected defect on the <code>${escapeHtml(rework.workflowId)}</code> runtime: ${escapeHtml(rework.injectedDefect)}. The deterministic verifier blocks compose, the rework callback repairs only the flagged nodes, and <code>runQaReworkLoop</code> stops as soon as the report passes — never exceeding <code>maxRounds = ${rework.maxRounds}</code>.</p>`,
    `<div class="rework-summary"><span class="badge pass">stopped: ${escapeHtml(rework.result.stoppedReason)}</span><span class="badge dark">${rework.result.reworkAttempts} / ${rework.maxRounds} rework attempt${rework.result.reworkAttempts === 1 ? '' : 's'}</span><span class="badge dark">${rework.result.totalRounds} verification round${rework.result.totalRounds === 1 ? '' : 's'}</span><span class="badge dark">score ${first?.report.score ?? 0} → ${last?.report.score ?? 0}</span></div>`,
    `<div class="rework-timeline">${entries}</div>`,
    `</section>`,
  ].join('')
}

const PREVIEW_STYLES = `
:root{--bg:#f4f5fb;--card:#ffffff;--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--indigo:#4f46e5;--indigo-soft:#eef2ff;--green:#059669;--green-soft:#ecfdf5;--red:#dc2626;--red-soft:#fef2f2;--amber:#d97706;--amber-soft:#fffbeb;--radius:14px}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
code,pre,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}
a{color:var(--indigo)}
.hero{background:radial-gradient(1200px 500px at 15% -10%,#4338ca 0%,transparent 60%),linear-gradient(135deg,#0f172a 0%,#1e1b4b 55%,#312e81 100%);color:#f8fafc;padding:48px 24px 56px}
.hero-inner{max-width:1180px;margin:0 auto}
.brand{display:flex;align-items:center;gap:12px;font-weight:700;letter-spacing:.02em;font-size:15px;color:#c7d2fe}
.brand-mark{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg,#818cf8,#22d3ee);color:#0f172a;font-weight:800}
.hero h1{font-size:clamp(28px,4vw,44px);line-height:1.12;margin:18px 0 12px;max-width:820px;letter-spacing:-.01em}
.hero p{max-width:760px;color:#cbd5e1;font-size:16px;margin:0}
.hero-pills{display:flex;flex-wrap:wrap;gap:8px;margin-top:22px}
.hero-pills span{background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.18);padding:5px 12px;border-radius:999px;font-size:12.5px;color:#e0e7ff}
main{max-width:1180px;margin:-28px auto 64px;padding:0 24px}
.overview{background:var(--card);border:1px solid var(--line);border-radius:18px;box-shadow:0 18px 40px -24px rgba(15,23,42,.35);padding:20px;overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13.5px;min-width:720px}
th{text-align:left;color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.08em;padding:8px 10px;border-bottom:1px solid var(--line)}
td{padding:10px;border-bottom:1px solid var(--line);vertical-align:middle}
tr:last-child td{border-bottom:none}
.badge{display:inline-flex;align-items:center;gap:4px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:700;letter-spacing:.03em;white-space:nowrap}
.badge.pass{background:var(--green-soft);color:var(--green)}
.badge.fail{background:var(--red-soft);color:var(--red)}
.badge.dark{background:#eef2ff;color:#3730a3}
.chip{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:600;background:#eef2ff;color:#3730a3;white-space:nowrap}
.chip.cast{background:#ecfeff;color:#0e7490}
.chip.token{background:#fef3c7;color:#92400e;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}
.chip.duration{background:#e0e7ff;color:#3730a3}
.chip.muted-chip{background:#f1f5f9;color:#64748b;font-weight:500}
.chip-label{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-right:4px}
.muted{color:var(--muted)}
.eyebrow{font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--indigo)}
section.mode,.rework{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:26px;margin-top:26px;box-shadow:0 10px 30px -22px rgba(15,23,42,.3)}
.mode-head{display:flex;justify-content:space-between;gap:18px;flex-wrap:wrap;align-items:flex-start}
.mode-head h2,.rework h2{margin:4px 0 4px;font-size:24px;letter-spacing:-.01em}
.mode-title{margin:0;color:var(--muted);font-size:14px}
.mode-badges{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}
.plan-line{display:flex;gap:10px;align-items:flex-start;margin-top:14px;font-size:13.5px;background:#f8fafc;border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.stat-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px;margin:16px 0 4px}
.stat{background:#f8fafc;border:1px solid var(--line);border-radius:12px;padding:10px 12px;display:flex;flex-direction:column}
.stat .num{font-size:20px;font-weight:800;letter-spacing:-.02em}
.stat .lbl{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.07em}
h3.sub{margin:28px 0 12px;font-size:15px;letter-spacing:.02em}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:16px}
.shot-card{border:1px solid var(--line);border-radius:var(--radius);padding:14px;background:#fff;display:flex;flex-direction:column;gap:10px;min-width:0}
.shot-top{display:flex;align-items:center;gap:8px}
.shot-index{font:700 11px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--indigo);background:var(--indigo-soft);border-radius:6px;padding:5px 6px}
.shot-top h4{margin:0;font-size:14.5px;flex:1;min-width:0}
.thumb{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:10px;background:#0f172a;border:1px solid var(--line)}
.meta-grid{display:flex;flex-direction:column;gap:5px}
.meta-grid.tight{gap:3px;border-top:1px dashed var(--line);padding-top:8px}
.meta-line{display:flex;gap:8px;font-size:12.5px;line-height:1.45}
.meta-line .k{flex:0 0 78px;color:var(--muted);font-size:10.5px;text-transform:uppercase;letter-spacing:.07em;padding-top:2px}
.meta-line .v{flex:1;min-width:0;overflow-wrap:anywhere}
.chip-row{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
details.prompt{border-top:1px dashed var(--line);padding-top:8px;font-size:12.5px}
details summary{cursor:pointer;color:var(--indigo);font-weight:600;font-size:12px;outline:none}
details pre{margin:8px 0 0;white-space:pre-wrap;word-break:break-word;background:#0f172a;color:#e2e8f0;padding:10px 12px;border-radius:10px;font-size:11.5px;line-height:1.55;max-height:220px;overflow:auto}
.topology{background:#f8fafc;border:1px solid var(--line);border-radius:var(--radius);padding:10px;overflow-x:auto}
.topology-svg{display:block;width:100%;min-width:760px;height:auto}
.legend{display:flex;flex-wrap:wrap;align-items:center;gap:14px;margin-top:8px;font-size:12px;color:#334155}
.legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:middle}
details.edges{margin-top:10px;font-size:12.5px}
details.edges ul{margin:8px 0 0;padding:0;list-style:none;display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:4px 16px}
details.edges li{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
details.edges code{background:#f1f5f9;border-radius:5px;padding:1px 6px;font-size:11.5px}
.qa-panel{margin-top:6px}
.qa-head{display:flex;align-items:center;flex-wrap:wrap;gap:12px;background:#f8fafc;border:1px solid var(--line);border-radius:12px;padding:12px 14px}
.score-num{font-size:26px;font-weight:800;letter-spacing:-.03em}
.score-num small{font-size:12px;color:var(--muted);font-weight:600}
.score-num.small{font-size:20px}
.score-bar{flex:1 1 180px;height:8px;border-radius:999px;background:#e2e8f0;overflow:hidden;min-width:120px}
.score-bar span{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#10b981,#22d3ee)}
.rules{display:flex;flex-direction:column;gap:8px;margin-top:10px}
.rule{border:1px solid var(--line);border-radius:12px;padding:10px 12px;background:#fff}
.rule.ok{border-left:4px solid var(--green)}
.rule.bad{border-left:4px solid var(--red);background:#fffafa}
.rule.skipped{border-left:4px solid #94a3b8}
.rule-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}
.rule-icon{width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;font-weight:800;font-size:12px;background:#f1f5f9}
.rule.ok .rule-icon{background:var(--green-soft);color:var(--green)}
.rule.bad .rule-icon{background:var(--red-soft);color:var(--red)}
.rule-title{font-weight:650;flex:1;min-width:180px}
.rule-head code,.issue-top code{font-size:11px;background:#f1f5f9;border-radius:5px;padding:1px 6px;color:#475569}
.rule-counts{font-size:11.5px;color:var(--muted);white-space:nowrap}
.issues{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:6px}
.issue{border-radius:9px;padding:8px 10px;font-size:12.5px;background:#fff7ed;border:1px solid #fed7aa}
.issue.error{background:var(--red-soft);border-color:#fecaca}
.issue-top{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:3px}
.sev{font-size:9.5px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;padding:1px 6px;border-radius:999px;background:#fee2e2;color:#b91c1c}
.issue.warning .sev{background:#fef3c7;color:#92400e}
.node-ref{font:600 11px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#3730a3;background:#eef2ff;padding:1px 6px;border-radius:5px}
.issue-msg{margin:0 0 2px;color:#1e293b}
.issue-fix{margin:0;color:#475569;font-size:12px}
.rework{margin-top:30px;border-color:#c7d2fe;background:linear-gradient(180deg,#f5f3ff 0%,#ffffff 120px)}
.rework .lede{color:#475569;max-width:900px;margin:8px 0 14px;font-size:14px}
.rework-summary{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px}
.rework-timeline{display:flex;gap:12px;align-items:stretch;flex-wrap:wrap}
.rework-round{flex:1 1 320px;border:1px solid var(--line);border-radius:14px;padding:14px;background:#fff}
.rework-round.fail{border-color:#fecaca}
.rework-round.pass{border-color:#a7f3d0}
.rework-round-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px}
.round-num{font-weight:800;font-size:14px}
.rework-arrow{align-self:center;font-weight:700;color:var(--indigo);font-size:13px;white-space:nowrap}
.rework-note{margin:8px 0 0;font-size:12.5px;color:#4338ca;font-weight:600}
.ok-note{margin:8px 0 0;font-size:13px;color:var(--green);font-weight:600}
footer{max-width:1180px;margin:0 auto 48px;padding:0 24px;color:var(--muted);font-size:12.5px;display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between}
@media (max-width:640px){.hero{padding:34px 18px 44px}main{padding:0 14px}section.mode,.rework{padding:18px}.mode-badges{justify-content:flex-start}}
`

export function renderStoryboardPreviewHtml(report: DemoReport): string {
  const modeLinks = report.modes
    .map((result, index) => `<a href="#mode-${escapeHtml(result.mode)}" style="color:#e0e7ff;text-decoration:none">${index + 1}. ${escapeHtml(result.label)}</a>`)
    .join(' · ')

  const overviewRows = report.modes.map((result) => {
    const payload = result.stored.payload
    return [
      `<tr>`,
      `<td><a href="#mode-${escapeHtml(result.mode)}"><strong>${escapeHtml(result.mode)}</strong></a><br><span class="muted">${escapeHtml(result.label)}</span></td>`,
      `<td><code>${escapeHtml(payload.project.workflowMode ?? 'ai_short')}</code></td>`,
      `<td>${payload.nodes.length} / ${payload.edges.length}</td>`,
      `<td>${payload.shots.length}</td>`,
      `<td>${payload.characters.length}</td>`,
      `<td>${result.tokensByShot.flat().length}</td>`,
      `<td><span class="badge ${result.qa.passed ? 'pass' : 'fail'}">${result.qa.passed ? 'PASS' : 'FAIL'} · ${result.qa.score}/100</span></td>`,
      `</tr>`,
    ].join('')
  }).join('')

  const sections = report.modes.map((result, index) => renderModeSection(result, index)).join('')
  const reworkHtml = renderReworkSection(report.rework)

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="shotgraph ${escapeHtml(report.packageVersion)} offline demo">
<title>Shotgraph — Offline Storyboard Preview</title>
<style>${PREVIEW_STYLES}</style>
</head>
<body>
<header class="hero">
  <div class="hero-inner">
    <div class="brand"><span class="brand-mark">S</span> shotgraph <span class="muted" style="color:#a5b4fc;font-weight:500">v${escapeHtml(report.packageVersion)}</span></div>
    <h1>Offline storyboard preview: four planning paths, one deterministic QA gate.</h1>
    <p>Every card, node graph and QA report on this page was produced by the real LangGraph state machines running against the zero-dependency mock ports — no API keys, no network, no ffmpeg.</p>
    <div class="hero-pills"><span>4 / 4 paths passed QA</span><span>${report.modes.reduce((sum, item) => sum + item.stored.payload.nodes.length, 0)} nodes materialized</span><span>bounded rework loop: ${escapeHtml(report.rework.result.stoppedReason)}</span><span>self-contained HTML · no external assets</span><span>${modeLinks}</span></div>
  </div>
</header>
<main>
  <section class="overview" aria-label="Overview">
    <table>
      <thead><tr><th>Path</th><th>Workflow mode</th><th>Nodes / edges</th><th>Shots</th><th>Cast</th><th>@图片N tokens</th><th>QA gate</th></tr></thead>
      <tbody>${overviewRows}</tbody>
    </table>
  </section>
  ${reworkHtml}
  ${sections}
</main>
<footer>
  <span>Generated by <code>npm run demo</code> · deterministic output · zero external requests</span>
  <span>Artifacts: <code>tmp/demo/*.json</code> · <code>tmp/demo/storyboard-preview.html</code></span>
</footer>
</body>
</html>
`
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  const wallStart = performance.now()
  const report = await runDemo()
  const elapsed = Math.round(performance.now() - wallStart)
  const relativeOutput = path.relative(process.cwd(), report.outputDir).replace(/\\/g, '/') || '.'

  const lines: string[] = []
  lines.push(`Shotgraph v${report.packageVersion} — offline demo (no API keys, no network)`)
  for (const result of report.modes) {
    const payload = result.stored.payload
    lines.push(`  ✓ ${result.mode.padEnd(16)} ${result.stored.id}  ${String(payload.nodes.length).padStart(2)} nodes / ${String(payload.edges.length).padStart(2)} edges  QA ${String(result.qa.score).padStart(3)}/100 passed  ${result.stored.title}`)
  }
  const firstRound = report.rework.result.history[0]
  const lastRound = report.rework.result.history.at(-1)
  lines.push(`  ✓ ${'rework loop'.padEnd(16)} ${report.rework.workflowId}  injected "${report.rework.injectedDefect}"`)
  lines.push(`      round ${firstRound?.round ?? 0}: QA ${firstRound?.report.score ?? 0}/100 (${firstRound?.report.stats.errors ?? 0} errors) → automatic rework attempt 1 → round ${lastRound?.round ?? 0}: QA ${lastRound?.report.score ?? 0}/100 passed (${report.rework.result.reworkAttempts}/${report.rework.maxRounds} attempts, stopped: ${report.rework.result.stoppedReason})`)

  const jsonFiles = Object.keys(report.files).filter((name) => name.endsWith('.json')).sort()
  lines.push(`Artifacts written to ${relativeOutput}/ (${jsonFiles.length + 2} files, ran in ${report.durationMs.toFixed(1)} ms, wall ${elapsed} ms)`)
  lines.push(`  - ${relativeOutput}/storyboard-preview.html`)
  for (const name of jsonFiles) {
    lines.push(`  - ${relativeOutput}/${name}`)
  }
  lines.push(`  - ${relativeOutput}/report.json`)
  console.log(lines.join('\n'))
}

function isExecutedAsScript(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const modulePath = fileURLToPath(import.meta.url)
    return pathToFileURL(realpathSync(entry)).href === pathToFileURL(modulePath).href
  } catch {
    return false
  }
}

if (isExecutedAsScript()) {
  main().catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
}
