/**
 * Director → rerun planner bridge: the glasses case. Shot 5 removes the glasses, shot 18 puts them
 * back, and only shot 12 (another scene) was rendered with them on. Exactly that shot plus the
 * export rerun, untouched shots stay reusable, and after the retake the plan is zero reruns.
 */
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  buildDirectorRerun,
  createDirectorSession,
  planDirectorShoot,
  verifyStoryboardWorkflow,
  type DirectorEvidence,
  type DirectorSession,
} from '../src/index'
import {
  buildDirectorAttempt,
  buildDirectorShoot,
  createScriptedReviewers,
  runDirectorDemo,
  shotNodeId,
  type DirectorShootFixture,
} from '../examples/director-shoot'
import { errorCode } from './helpers'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')

interface Reviewed {
  shoot: DirectorShootFixture
  session: DirectorSession
}

/** Plans the 20-shot shoot and reviews every order in shooting order. */
async function reviewedShoot(mutate?: (evidence: DirectorEvidence) => void): Promise<Reviewed> {
  const shoot = buildDirectorShoot()
  const evidence = structuredClone(shoot.evidence)
  mutate?.(evidence)
  const plan = planDirectorShoot(shoot.input)
  const session = createDirectorSession(plan, { reviewers: createScriptedReviewers() })
  const idsOf = (kind: string): string[] => plan.tasks.filter((task) => task.kind === kind).map((task) => task.id)
  await session.review(idsOf('scene-review'), evidence)
  await session.review(idsOf('continuity-review'), evidence)
  await session.review(idsOf('performance-review'), evidence)
  return { shoot, session }
}

describe('buildDirectorRerun — glasses continuity across scenes', () => {
  it('confirms a re-shoot of shot 12 only and reruns just that node plus the export', async () => {
    const { shoot, session } = await reviewedShoot()
    const outcome = buildDirectorRerun({
      plan: session.plan,
      state: session.state,
      payload: shoot.payload,
      attempt: shoot.attempt,
    })

    expect(outcome.reshootShots).toEqual([shotNodeId(12)])
    expect(outcome.awaitingReviewShots).toEqual([])
    expect(outcome.unmappedShots).toEqual([])
    expect(outcome.plan.valid).toBe(true)
    expect(outcome.plan.rerun).toEqual([shotNodeId(12), 'compose-final'])
    expect(outcome.plan.reuse).toHaveLength(20)
    expect(outcome.plan.reuse).toContain('charcard-1')
    for (const index of [1, 2, 5, 11, 13, 18, 20]) {
      expect(outcome.plan.reuse).toContain(shotNodeId(index))
    }
    expect(outcome.settled).toBe(false)
  })

  it('attributes the finding to the shot node with the reviewing agent named', async () => {
    const { shoot, session } = await reviewedShoot()
    const { report, issues } = buildDirectorRerun({
      plan: session.plan,
      state: session.state,
      payload: shoot.payload,
      attempt: shoot.attempt,
    })
    expect(report.passed).toBe(false)
    expect(report.stats.errors).toBe(1)
    expect(report.rules).toEqual([])
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      ruleId: 'character-references',
      severity: 'error',
      nodeId: shotNodeId(12),
      shotId: shotNodeId(12),
      code: 'director-reshoot-continuity-review',
    })
    expect(issues[0]!.message).toContain('offline-continuity-reviewer')
    expect(issues[0]!.message).toContain('glasses:on')
  })

  it('keeps every other shot approved and only re-opens the rejected one', async () => {
    const { shoot, session } = await reviewedShoot()
    const before = session.approvals()
    expect(before.approved).toHaveLength(19)
    expect(before.reshootRequired).toEqual([shotNodeId(12)])

    const followUps = session.reopen(shotNodeId(12))
    expect(followUps.every((task) => task.shotIds.length === 1)).toBe(true)
    expect(session.approvals().approved).toHaveLength(19)
    expect(session.approvals().approved).not.toContain(shotNodeId(12))

    const retakeEvidence: DirectorEvidence = {
      ...shoot.evidence,
      [shotNodeId(12)]: { artifacts: ['mock://review/video-shot-12-retake.png'], observations: ['glasses:off'] },
    }
    await session.review(followUps.map((task) => task.id), retakeEvidence)
    expect(session.approvals().approved).toHaveLength(20)
  })

  it('plans zero reruns once the retake is recorded, without touching the other shots', async () => {
    const { shoot, session } = await reviewedShoot()
    const followUps = session.reopen(shotNodeId(12))
    await session.review(followUps.map((task) => task.id), {
      ...shoot.evidence,
      [shotNodeId(12)]: { artifacts: ['mock://review/video-shot-12-retake.png'], observations: ['glasses:off'] },
    })
    const retakeAttempt = buildDirectorAttempt(shoot.payload, {
      runId: 'run-director-20',
      attemptNumber: 1,
      overrides: {
        [shotNodeId(12)]: 'mock://renders/video-shot-12-retake.mp4',
        'compose-final': 'mock://exports/compose-final-retake.mp4',
      },
    })
    const outcome = buildDirectorRerun({
      plan: session.plan,
      state: session.state,
      payload: shoot.payload,
      attempt: retakeAttempt,
    })
    expect(outcome.report.passed).toBe(true)
    expect(outcome.plan.rerun).toEqual([])
    expect(outcome.plan.reuse).toHaveLength(22)
    expect(outcome.settled).toBe(true)
  })
})

describe('buildDirectorRerun — missing evidence and unmapped shots', () => {
  it('a shot whose review has no artifact is awaiting review: nothing approved, nothing regenerated', async () => {
    const { shoot, session } = await reviewedShoot((evidence) => {
      delete evidence[shotNodeId(12)]
    })
    expect(session.phase(shotNodeId(12))).toBe('reinspect-required')
    const outcome = buildDirectorRerun({
      plan: session.plan,
      state: session.state,
      payload: shoot.payload,
      attempt: shoot.attempt,
    })
    expect(outcome.reshootShots).toEqual([])
    expect(outcome.awaitingReviewShots).toEqual([shotNodeId(12)])
    expect(outcome.issues).toEqual([])
    // No QA error means no node is scheduled: re-inspection is a review, not a regeneration.
    expect(outcome.plan.rerun).toEqual([])
    expect(outcome.plan.valid).toBe(true)
    // …but the shoot is not settled, so a host that gates on `settled` cannot ship it.
    expect(outcome.settled).toBe(false)
  })

  it('a confirmed re-shoot with no executable node is reported instead of guessed', async () => {
    const { shoot, session } = await reviewedShoot()
    const outcome = buildDirectorRerun({
      plan: session.plan,
      state: session.state,
      payload: shoot.payload,
      attempt: shoot.attempt,
      nodeIdByShot: { [shotNodeId(12)]: 'video-shot-unknown' },
    })
    expect(outcome.reshootShots).toEqual([shotNodeId(12)])
    expect(outcome.unmappedShots).toEqual([shotNodeId(12)])
    expect(outcome.issues).toEqual([])
    expect(outcome.settled).toBe(false)
  })

  it('refuses a session state that belongs to another workflow', async () => {
    const { shoot, session } = await reviewedShoot()
    try {
      buildDirectorRerun({
        plan: session.plan,
        state: { ...session.state, workflowId: 'wf-other' },
        payload: shoot.payload,
        attempt: shoot.attempt,
      })
      throw new Error('expected a throw')
    } catch (error) {
      expect(errorCode(error)).toBe('INVALID_DIRECTOR_SESSION')
    }
  })

  it('maps shot ids to node ids explicitly when the graph names them differently', async () => {
    const shoot = buildDirectorShoot()
    const renamedId = (id: string): string => (id === shotNodeId(12) ? 'video-s12' : id)
    const renamed = {
      ...shoot.payload,
      nodes: shoot.payload.nodes.map((node) => ({
        ...node,
        id: renamedId(node.id),
        config: node.type === 'compose'
          ? { ...node.config, inputNodeIds: (node.config.inputNodeIds ?? []).map(renamedId) }
          : node.config,
      })),
      edges: shoot.payload.edges.map((edge) => ({
        ...edge,
        sourceNodeId: renamedId(edge.sourceNodeId),
        targetNodeId: renamedId(edge.targetNodeId),
      })),
    }
    const attempt = buildDirectorAttempt(renamed, { runId: 'run-renamed', attemptNumber: 1 })
    const plan = planDirectorShoot(shoot.input)
    const session = createDirectorSession(plan, { reviewers: createScriptedReviewers() })
    const idsOf = (kind: string): string[] => plan.tasks.filter((task) => task.kind === kind).map((task) => task.id)
    await session.review(idsOf('scene-review'), shoot.evidence)
    await session.review(idsOf('continuity-review'), shoot.evidence)
    await session.review(idsOf('performance-review'), shoot.evidence)

    const outcome = buildDirectorRerun({
      plan,
      state: session.state,
      payload: renamed,
      attempt,
      nodeIdByShot: { [shotNodeId(12)]: 'video-s12' },
    })
    expect(outcome.plan.rerun).toEqual(['video-s12', 'compose-final'])
    expect(outcome.unmappedShots).toEqual([])
  })
})

describe('director demo — end-to-end offline story', () => {
  it('20 shots: resume without re-dispatch, one confirmed re-shoot, zero reruns after the retake', async () => {
    const summary = await runDirectorDemo()
    expect(summary.shotCount).toBe(20)
    expect(summary.sceneTasks).toBe(4)
    expect(summary.continuityTasks).toBe(2)
    expect(summary.performanceTasks).toBe(2)
    expect(summary.replayedOrders).toEqual(['scene-S3#1', 'scene-S4#1'])
    expect(summary.continuityTaskId).toBe('continuity-glasses-after-video-shot-5')
    expect(summary.firstCut.reshootShots).toEqual([shotNodeId(12)])
    expect(summary.firstCut.plan.rerun).toEqual([shotNodeId(12), 'compose-final'])
    expect(summary.firstCut.plan.reuse).toHaveLength(20)
    expect(summary.retake.plan.rerun).toEqual([])
    expect(summary.retake.settled).toBe(true)
    expect(summary.followUpTaskIds).toContain('continuity-glasses-after-video-shot-5#reopen-1')
    expect(summary.approvalsAfterRetake).toEqual({ approved: 20, reshootRequired: [], reinspectRequired: [] })
  })

  it('the 20-shot graph still passes the deterministic QA gate with runtime evidence', () => {
    const shoot = buildDirectorShoot()
    const runtime = Object.fromEntries(Object.entries(shoot.attempt.nodes).map(([nodeId, entry]) => [nodeId, {
      status: entry.status,
      outputUrl: entry.outputUrl,
      outputs: entry.outputs,
    }]))
    const report = verifyStoryboardWorkflow({ ...shoot.payload, runtime })
    expect(report.passed).toBe(true)
    expect(report.issues.filter((issue) => issue.severity === 'error')).toEqual([])
  })

  it('runs as a script: exit 0 and prints the first plan and the settled plan', async () => {
    const { stdout } = await execFileAsync(process.execPath, [tsxCli, path.join(repoRoot, 'examples', 'director-shoot.ts')], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
      timeout: 60_000,
    })
    expect(stdout).toContain('20 shots')
    expect(stdout).toContain('rerun [video-shot-12, compose-final]')
    expect(stdout).toContain('rerun [none]')
    expect(stdout).toContain('no model inspected the footage')
  }, 90_000)
})
