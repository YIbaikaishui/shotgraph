/**
 * Offline director demo — a 20-shot short drama, four scenes, one continuity track.
 *
 *   npx tsx examples/director-shoot.ts
 *
 * What it demonstrates, with no model calls, no network and no files written:
 *
 *  1. `planDirectorShoot` turns 4 scenes + the glasses continuity changes (shot 5 removes them,
 *     shot 18 puts them back) into 8 review work orders: 4 scene reviews, 2 continuity span reviews
 *     (shots 6..17 must keep `glasses: off`, shots 19..20 must keep them on) and 2 performance
 *     beats (shot 5, shot 18).
 *  2. `DirectorSession` dispatches those orders to injected specialist agents. The run is
 *     interrupted after two scene reviews; a session resumed from the serialized state gets the
 *     same work order ids back (`dispatch: 'replayed'`) instead of dispatching them again.
 *  3. The continuity review reads the declared observations. Shot 12 was rendered with the glasses
 *     back on, in another scene, so it is the only shot confirmed for a re-shoot.
 *  4. `buildDirectorRerun` hands that one finding to `planWorkflowRerun`: only `video-shot-12` and
 *     `compose-final` rerun; the other 19 shots and the character card are reused.
 *  5. After the retake, the session re-reviews shot 12 only, and the re-planned verdict is zero
 *     reruns. Untouched shots never lost their approvals.
 *
 * The reviewers below are deterministic offline stand-ins for injected agents. They judge declared
 * observations, so nothing here claims that a model watched the footage.
 */
import { realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  buildDirectorRerun,
  createDirectorSession,
  planDirectorShoot,
  recordNodeRetry,
  resolveRecordedInputs,
  resumeDirectorSession,
  type DirectorEvidence,
  type DirectorReviewPort,
  type DirectorReviewRequest,
  type DirectorReviewers,
  type DirectorRerunOutcome,
  type DirectorShootInput,
  type QaAttempt,
  type QaNodeRuntime,
  type QaPlanWorkflowPayload,
  type WorkflowEdge,
  type WorkflowNode,
} from '../src/index'

export const DIRECTOR_WORKFLOW_ID = 'wf-director-20'
export const DIRECTOR_SHOT_COUNT = 20

const SCENES = [
  { id: 'S1', title: 'Night campus gate', from: 1, to: 5 },
  { id: 'S2', title: 'Dorm corridor', from: 6, to: 10 },
  { id: 'S3', title: 'Stairwell', from: 11, to: 15 },
  { id: 'S4', title: 'Rooftop', from: 16, to: 20 },
] as const

export function shotNodeId(index: number): string {
  return `video-shot-${index}`
}

export interface DirectorShootFixture {
  payload: QaPlanWorkflowPayload
  input: DirectorShootInput
  /** Declared evidence for every shot; shot 12 contradicts the glasses expectation. */
  evidence: DirectorEvidence
  /** Recorded execution of the first cut, with shot 12 having had the glasses back on. */
  attempt: QaAttempt
}

/** A deterministic 20-shot graph: one character card, 20 image-reference video nodes, one export. */
export function buildDirectorPayload(): QaPlanWorkflowPayload {
  const nodes: WorkflowNode[] = [{
    id: 'charcard-1',
    type: 'image',
    title: 'Lin Xiaoman turnaround',
    config: {
      prompt: 'Character turnaround card: front, side and back view of the same 22-year-old woman in a dark coat, consistent face and hairstyle.',
      model: 'mock-image-standard',
    },
  }]
  const edges: WorkflowEdge[] = []
  const shotIds: string[] = []
  for (let index = 1; index <= DIRECTOR_SHOT_COUNT; index += 1) {
    const id = shotNodeId(index)
    shotIds.push(id)
    nodes.push({
      id,
      type: 'video',
      title: `Shot ${index}`,
      config: {
        prompt: `Shot ${index}: night-campus short-drama beat ${index}, 9:16, consistent character, wardrobe and props.`,
        model: 'mock-video-standard',
        duration: 4,
        aspect_ratio: '9:16',
        mode: 'image-reference',
        image_url: '{{charcard-1.output_url}}',
        image_urls: ['{{charcard-1.output_url}}'],
      },
    })
    edges.push({ id: `edge-card-${index}`, sourceNodeId: 'charcard-1', targetNodeId: id })
  }
  nodes.push({
    id: 'compose-final',
    type: 'compose',
    title: 'Episode export',
    config: { compose_mode: 'concat', inputNodeIds: shotIds },
  })
  for (const [index, shotId] of shotIds.entries()) {
    edges.push({ id: `edge-compose-${index + 1}`, sourceNodeId: shotId, targetNodeId: 'compose-final' })
  }
  return { id: DIRECTOR_WORKFLOW_ID, title: 'Night campus — 20 shots', nodes, edges }
}

/** Deterministic full execution of every executable node; overrides replace single artifacts. */
export function buildDirectorAttempt(
  payload: QaPlanWorkflowPayload,
  options: { runId: string; attemptNumber: number; overrides?: Record<string, string> } = { runId: 'run-director-20', attemptNumber: 1 },
): QaAttempt {
  const workflowId = payload.id ?? DIRECTOR_WORKFLOW_ID
  const target = { ...payload, id: workflowId }
  const nodes: QaAttempt['nodes'] = {}
  for (const node of payload.nodes) {
    if (node.type === 'text') continue
    const outputUrl = options.overrides?.[node.id] ?? `mock://renders/${node.id}-a${options.attemptNumber}.mp4`
    const runtime: QaNodeRuntime = { status: 'succeeded', outputUrl }
    nodes[node.id] = recordNodeRetry(target, { nodeId: node.id, attemptNumber: options.attemptNumber, runtime }).evidence
  }
  const inputs = resolveRecordedInputs(target, nodes)
  for (const nodeId of Object.keys(nodes)) {
    if (inputs[nodeId]) nodes[nodeId] = { ...nodes[nodeId]!, inputs: inputs[nodeId] }
  }
  return { runId: options.runId, workflowId, attemptNumber: options.attemptNumber, nodes }
}

/** `glasses: off` between shot 5 and shot 18; shot 12 was captured with them back on. */
export function buildDirectorEvidence(): DirectorEvidence {
  const evidence: DirectorEvidence = {}
  for (let index = 1; index <= DIRECTOR_SHOT_COUNT; index += 1) {
    const expected = index <= 5 || index >= 18 ? 'on' : 'off'
    const observed = index === 12 ? 'on' : expected
    evidence[shotNodeId(index)] = {
      artifacts: [`mock://review/${shotNodeId(index)}-keyframe.png`],
      observations: [`glasses:${observed}`, 'wardrobe:dark-coat'],
    }
  }
  return evidence
}

export function buildDirectorShoot(): DirectorShootFixture {
  const payload = buildDirectorPayload()
  const input: DirectorShootInput = {
    workflowId: DIRECTOR_WORKFLOW_ID,
    scenes: SCENES.map((scene) => ({
      id: scene.id,
      title: scene.title,
      shotIds: Array.from({ length: scene.to - scene.from + 1 }, (_unused, offset) => shotNodeId(scene.from + offset)),
    })),
    continuity: [
      { shotId: shotNodeId(5), feature: 'glasses', state: 'off', note: 'Lin Xiaoman takes her glasses off before the confrontation.' },
      { shotId: shotNodeId(18), feature: 'glasses', state: 'on', note: 'She puts them back on for the rooftop resolution.' },
    ],
  }
  return {
    payload,
    input,
    evidence: buildDirectorEvidence(),
    attempt: buildDirectorAttempt(payload, { runId: 'run-director-20', attemptNumber: 1 }),
  }
}

function observationOf(request: DirectorReviewRequest, shotId: string, feature: string): string | undefined {
  for (const observation of request.evidence[shotId]?.observations ?? []) {
    const match = /^\s*([^:=]+?)\s*[:=]\s*(.+?)\s*$/.exec(observation)
    if (match && match[1] === feature) return match[2]
  }
  return undefined
}

function artifactCount(request: DirectorReviewRequest, shotId: string): number {
  return (request.evidence[shotId]?.artifacts ?? []).filter((artifact) => artifact.trim() !== '').length
}

/**
 * Deterministic offline reviewers. Each one answers only from the artifacts and observations the
 * host supplied; a shot without an artifact comes back as `reinspect`, never as a pass.
 */
export function createScriptedReviewers(): DirectorReviewers {
  const scene: DirectorReviewPort = {
    id: 'offline-scene-reviewer',
    review(request) {
      return {
        taskId: request.task.id,
        agentId: scene.id,
        reviews: request.task.shotIds.map((shotId) => (artifactCount(request, shotId) > 0
          ? { shotId, verdict: 'approved' as const, reason: 'frame supplied and within the scene beat' }
          : { shotId, verdict: 'reinspect' as const, reason: 'no scene frame supplied' })),
      }
    },
  }

  const continuity: DirectorReviewPort = {
    id: 'offline-continuity-reviewer',
    review(request) {
      const expectation = request.task.expectation
      return {
        taskId: request.task.id,
        agentId: continuity.id,
        reviews: request.task.shotIds.map((shotId) => {
          if (artifactCount(request, shotId) === 0 || !expectation) {
            return { shotId, verdict: 'reinspect' as const, reason: 'no artifact to judge continuity from' }
          }
          const declared = observationOf(request, shotId, expectation.feature)
          const reason = declared === undefined
            ? `the artifact does not declare ${expectation.feature}, so continuity cannot be confirmed`
            : `declared ${expectation.feature}:${declared}, expected ${expectation.feature}:${expectation.state}`
          return {
            shotId,
            verdict: declared === expectation.state ? 'approved' as const : 'reshoot' as const,
            reason,
          }
        }),
      }
    },
  }

  const performance: DirectorReviewPort = {
    id: 'offline-performance-reviewer',
    review(request) {
      const expectation = request.task.expectation
      return {
        taskId: request.task.id,
        agentId: performance.id,
        reviews: request.task.shotIds.map((shotId) => {
          if (artifactCount(request, shotId) === 0) {
            return { shotId, verdict: 'reinspect' as const, reason: 'no clip to judge the acting beat from' }
          }
          const declared = expectation ? observationOf(request, shotId, expectation.feature) : undefined
          return {
            shotId,
            verdict: 'approved' as const,
            reason: declared === undefined
              ? 'the beat is performed in the supplied clip'
              : `the beat ends with ${expectation!.feature}:${declared}`,
          }
        }),
      }
    },
  }

  return { scene, continuity, performance }
}

export interface DirectorDemoSummary {
  shotCount: number
  taskCount: number
  sceneTasks: number
  continuityTasks: number
  performanceTasks: number
  /** Work order ids the resume returned unchanged instead of dispatching again. */
  replayedOrders: string[]
  versionAfterResume: number
  continuityTaskId: string
  firstCut: DirectorRerunOutcome
  followUpTaskIds: string[]
  retake: DirectorRerunOutcome
  approvalsAfterRetake: { approved: number; reshootRequired: string[]; reinspectRequired: string[] }
  sessionVersion: number
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(`director demo story broke: ${message}`)
}

export async function runDirectorDemo(): Promise<DirectorDemoSummary> {
  const shoot = buildDirectorShoot()
  const plan = planDirectorShoot(shoot.input)
  const reviewers = createScriptedReviewers()
  const session = createDirectorSession(plan, { reviewers })

  const taskIdsOf = (kind: 'scene-review' | 'continuity-review' | 'performance-review'): string[] => plan.tasks
    .filter((task) => task.kind === kind)
    .map((task) => task.id)

  const sceneTaskIds = taskIdsOf('scene-review')
  const continuityTaskIds = taskIdsOf('continuity-review')
  const performanceTaskIds = taskIdsOf('performance-review')

  // The shoot is interrupted after two scene reviews have been recorded and all four dispatched.
  session.dispatch(sceneTaskIds)
  await session.review(sceneTaskIds.slice(0, 2), shoot.evidence)

  const resumed = resumeDirectorSession(plan, session.serialize(), reviewers)
  // Only the orders still in flight come back: the completed scene reviews are not re-dispatched.
  const inFlightSceneTasks = sceneTaskIds.slice(2)
  const replayed = resumed.dispatch(inFlightSceneTasks)
  for (const order of replayed) expect(order.dispatch === 'replayed', `work order ${order.id} was dispatched twice`)
  expect(
    replayed.map((order) => order.taskId).join(',') === inFlightSceneTasks.join(','),
    `resume re-dispatched the wrong orders: ${replayed.map((order) => order.id).join(', ')}`,
  )
  const versionAfterResume = resumed.version

  await resumed.review(sceneTaskIds.slice(2), shoot.evidence)
  const continuity = await resumed.review(continuityTaskIds, shoot.evidence)
  expect(continuity.completed.length === continuityTaskIds.length, 'a continuity span was not reviewed')
  await resumed.review(performanceTaskIds, shoot.evidence)

  const firstCut = buildDirectorRerun({
    plan,
    state: resumed.state,
    payload: shoot.payload,
    attempt: shoot.attempt,
  })
  expect(firstCut.reshootShots.length === 1 && firstCut.reshootShots[0] === shotNodeId(12), `expected only shot 12 to be confirmed for a re-shoot, got ${firstCut.reshootShots.join(', ')}`)
  expect(firstCut.awaitingReviewShots.length === 0, `shots awaiting review: ${firstCut.awaitingReviewShots.join(', ')}`)
  expect(firstCut.plan.rerun.join(',') === [shotNodeId(12), 'compose-final'].join(','), `unexpected rerun set ${firstCut.plan.rerun.join(', ')}`)
  expect(firstCut.plan.reuse.length === DIRECTOR_SHOT_COUNT, `expected the other 19 shots plus the character card to be reusable, got ${firstCut.plan.reuse.length}`)

  // The host re-runs exactly the planned nodes and re-reviews shot 12 for the same shot revision.
  const retakeAttempt = buildDirectorAttempt(shoot.payload, {
    runId: 'run-director-20',
    attemptNumber: 1,
    overrides: {
      [shotNodeId(12)]: 'mock://renders/video-shot-12-retake.mp4',
      'compose-final': 'mock://exports/compose-final-retake.mp4',
    },
  })
  const retakeEvidence: DirectorEvidence = {
    ...shoot.evidence,
    [shotNodeId(12)]: {
      artifacts: ['mock://review/video-shot-12-retake-keyframe.png'],
      observations: ['glasses:off', 'wardrobe:dark-coat'],
    },
  }
  const followUps = resumed.reopen(shotNodeId(12))
  await resumed.review(followUps.map((task) => task.id), retakeEvidence)

  const retake = buildDirectorRerun({
    plan,
    state: resumed.state,
    payload: shoot.payload,
    attempt: retakeAttempt,
  })
  expect(retake.plan.rerun.length === 0, `after the retake, ${retake.plan.rerun.join(', ')} still schedules work`)
  expect(retake.settled, 'the session is not settled after the retake')
  expect(retake.plan.reuse.length === DIRECTOR_SHOT_COUNT + 2, `expected every node to be reusable, got ${retake.plan.reuse.length}`)

  const approvals = resumed.approvals()
  return {
    shotCount: plan.shots.length,
    taskCount: plan.tasks.length,
    sceneTasks: sceneTaskIds.length,
    continuityTasks: continuityTaskIds.length,
    performanceTasks: performanceTaskIds.length,
    replayedOrders: replayed.map((order) => order.id),
    versionAfterResume,
    continuityTaskId: plan.spans.find((span) => span.shotIds.includes(shotNodeId(12)))?.taskId ?? continuityTaskIds[0]!,
    firstCut,
    followUpTaskIds: followUps.map((task) => task.id),
    retake,
    approvalsAfterRetake: {
      approved: approvals.approved.length,
      reshootRequired: approvals.reshootRequired,
      reinspectRequired: approvals.reinspectRequired,
    },
    sessionVersion: resumed.version,
  }
}

export function formatDirectorSummary(summary: DirectorDemoSummary): string {
  const lines: string[] = []
  lines.push('Director work orders — offline (no model call, no network, nothing written)')
  lines.push(`  planned         ${summary.shotCount} shots · ${summary.taskCount} review orders (${summary.sceneTasks} scene, ${summary.continuityTasks} continuity, ${summary.performanceTasks} performance)`)
  lines.push(`  resumed         ${summary.replayedOrders.length} work orders replayed unchanged at version ${summary.versionAfterResume}`)
  lines.push(`  continuity      ${summary.continuityTaskId} → shot 12 confirmed for a re-shoot`)
  lines.push(`  first cut       rerun [${summary.firstCut.plan.rerun.join(', ')}] · reuse ${summary.firstCut.plan.reuse.length} nodes · valid ${summary.firstCut.plan.valid}`)
  lines.push(`  review report   ${summary.firstCut.report.issues.length} error(s) — ${summary.firstCut.report.issues.map((issue) => `${issue.code} (${issue.shotId})`).join(', ')}`)
  lines.push(`  retake          re-reviewed ${summary.followUpTaskIds.join(', ')}`)
  lines.push(`  settled         rerun [${summary.retake.plan.rerun.join(', ') || 'none'}] · reuse ${summary.retake.plan.reuse.length} nodes · settled ${summary.retake.settled}`)
  lines.push(`  approvals       ${summary.approvalsAfterRetake.approved}/${summary.shotCount} shots approved at their current revision, ${summary.approvalsAfterRetake.reshootRequired.length} re-shoot, ${summary.approvalsAfterRetake.reinspectRequired.length} awaiting re-inspection (session version ${summary.sessionVersion})`)
  lines.push('  note            verdicts above come from the host-declared evidence and the scripted reviewers;')
  lines.push('                  no model inspected the footage and no media was generated.')
  return lines.join('\n')
}

export async function main(): Promise<void> {
  const summary = await runDirectorDemo()
  console.log(formatDirectorSummary(summary))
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
