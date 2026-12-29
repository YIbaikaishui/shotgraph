/**
 * DirectorSession: idempotent dispatch, resume without re-dispatching, evidence-gated verdicts,
 * per-shot revision approvals and re-review work orders.
 */
import { describe, expect, it } from 'vitest'

import {
  createDirectorSession,
  planDirectorShoot,
  resumeDirectorSession,
  type DirectorReviewers,
  type DirectorSessionState,
} from '../src/index'
import { buildDirectorShoot, createScriptedReviewers } from '../examples/director-shoot'
import { errorCode } from './helpers'

function setup(reviewers: DirectorReviewers = createScriptedReviewers()) {
  const shoot = buildDirectorShoot()
  const plan = planDirectorShoot(shoot.input)
  return { shoot, plan, reviewers, session: createDirectorSession(plan, { reviewers }) }
}

/** Runs `action` and returns the error code it threw. */
function codeOfThrow(action: () => unknown): string | undefined {
  try {
    action()
  } catch (error) {
    return errorCode(error)
  }
  return undefined
}

async function asyncCodeOfThrow(action: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await action()
  } catch (error) {
    return errorCode(error)
  }
  return undefined
}

const APPROVING_CONTINUITY: DirectorReviewers = {
  continuity: {
    id: 'hostile-approver',
    review: (request) => ({
      taskId: request.task.id,
      agentId: 'hostile-approver',
      reviews: request.task.shotIds.map((shotId) => ({
        shotId,
        verdict: 'approved' as const,
        reason: 'looks fine to me',
      })),
    }),
  },
}

describe('DirectorSession — dispatch and resume', () => {
  it('首次派工创建 work order，重复派工返回同一 id 且不推进版本', () => {
    const { session } = setup()
    const [order] = session.dispatch(['scene-S1'])
    expect(order).toMatchObject({ id: 'scene-S1#1', taskId: 'scene-S1', dispatch: 'new', assignedTo: 'offline-scene-reviewer' })
    expect(order.requestedRevisions['video-shot-1']).toBe(1)
    const version = session.version
    const [again] = session.dispatch(['scene-S1'])
    expect(again.dispatch).toBe('replayed')
    expect(again.id).toBe(order.id)
    expect(session.version).toBe(version)
    expect(session.tasks().find((task) => task.id === 'scene-S1')).toMatchObject({ status: 'dispatched', dispatchCount: 1 })
  })

  it('中断后用序列化状态恢复：同一 work order 回来，不重复派工、不丢进度', async () => {
    const { shoot, plan, reviewers, session } = setup()
    const sceneTaskIds = plan.tasks.filter((task) => task.kind === 'scene-review').map((task) => task.id)
    session.dispatch(sceneTaskIds)
    await session.review(sceneTaskIds.slice(0, 2), shoot.evidence)

    const resumed = resumeDirectorSession(plan, session.serialize(), reviewers)
    expect(resumed.version).toBe(session.version)
    expect(resumed.approvals().approved).toContain('video-shot-1')
    const replayed = resumed.dispatch(sceneTaskIds.slice(2))
    expect(replayed.map((order) => [order.id, order.dispatch])).toEqual([
      ['scene-S3#1', 'replayed'],
      ['scene-S4#1', 'replayed'],
    ])
    expect(resumed.version).toBe(session.version)
    expect(resumed.tasks().filter((task) => task.dispatchCount > 1)).toEqual([])
  })

  it('只派发已注入对应审查者的任务；缺审查者时拒绝派工，也绝不产生批准', () => {
    const { session } = setup({})
    expect(codeOfThrow(() => session.dispatch(['scene-S1']))).toBe('DIRECTOR_REVIEWER_MISSING')
    expect(session.dispatchableTasks()).toEqual([])
    expect(session.approvals()).toEqual({
      approved: [],
      reshootRequired: [],
      reinspectRequired: [],
      pending: expect.arrayContaining(['video-shot-1']),
    })
  })

  it('已完成的任务不能被重复派工或二次记录', async () => {
    const { shoot, session } = setup()
    await session.review(['scene-S1'], shoot.evidence)
    expect(codeOfThrow(() => session.dispatch(['scene-S1']))).toBe('INVALID_DIRECTOR_TASK')
    expect(codeOfThrow(() => session.record({
      taskId: 'scene-S1',
      agentId: 'offline-scene-reviewer',
      reviews: [],
    }))).toBe('INVALID_DIRECTOR_TASK')
    const outcome = await session.review(['scene-S1'], shoot.evidence)
    expect(outcome.skipped).toEqual([{ taskId: 'scene-S1', reason: 'already-reviewed' }])
  })

  it('恢复时校验 schema / workflow / 任务集合', () => {
    const { plan, session } = setup()
    const state = session.serialize()
    expect(codeOfThrow(() => resumeDirectorSession(plan, { ...state, schema: 'nope' as DirectorSessionState['schema'] }))).toBe('INVALID_DIRECTOR_SESSION')
    expect(codeOfThrow(() => resumeDirectorSession(plan, { ...state, workflowId: 'other' }))).toBe('INVALID_DIRECTOR_SESSION')
    const missingTask = session.serialize()
    delete missingTask.tasks['scene-S1']
    expect(codeOfThrow(() => resumeDirectorSession(plan, missingTask))).toBe('INVALID_DIRECTOR_SESSION')
    const unknownTask = session.serialize()
    unknownTask.tasks['ghost-task'] = { id: 'ghost-task', status: 'pending', dispatchCount: 0 }
    expect(codeOfThrow(() => resumeDirectorSession(plan, unknownTask))).toBe('INVALID_DIRECTOR_SESSION')
  })
})

describe('DirectorSession — verdicts are evidence-gated', () => {
  it('没有证据时，即使审查者说 approved 也降级为 reinspect，不算通过', async () => {
    const { session } = setup(APPROVING_CONTINUITY)
    const outcome = await session.review(['continuity-glasses-after-video-shot-5'], {})
    const completed = outcome.completed[0]!
    expect(completed.verdicts['video-shot-12']).toBe('reinspect')
    expect(completed.downgraded).toContain('video-shot-12')
    expect(outcome.missingEvidence).toEqual([{
      taskId: 'continuity-glasses-after-video-shot-5',
      shotIds: expect.arrayContaining(['video-shot-6', 'video-shot-12']),
    }])
    expect(session.phase('video-shot-12')).toBe('reinspect-required')
    expect(session.approvals().approved).toEqual([])
  })

  it('只有部分镜头有证据时，缺证据的镜头单独留作复查', async () => {
    const { shoot, session } = setup(APPROVING_CONTINUITY)
    const partial = { ...shoot.evidence }
    delete partial['video-shot-12']
    const outcome = await session.review(['continuity-glasses-after-video-shot-5'], partial)
    expect(outcome.missingEvidence[0]!.shotIds).toEqual(['video-shot-12'])
    expect(session.phase('video-shot-12')).toBe('reinspect-required')
    expect(session.phase('video-shot-11')).toBe('approved')
  })

  it('声明的观测与连续性预期冲突时强制 reshop，即使审查者批准', async () => {
    const { shoot, session } = setup(APPROVING_CONTINUITY)
    const outcome = await session.review(['continuity-glasses-after-video-shot-5'], shoot.evidence)
    expect(outcome.completed[0]!.contradicted).toEqual(['video-shot-12'])
    expect(outcome.completed[0]!.verdicts['video-shot-12']).toBe('reshoot')
    const result = session.state.results.at(-1)!
    expect(result.reviews.find((review) => review.shotId === 'video-shot-12')!.reason).toContain('contradicts the expected glasses:off')
    expect(session.phase('video-shot-12')).toBe('reshoot-required')
  })

  it('审查者必须用自己的 id 签名，且不能评论任务范围外的镜头', async () => {
    const { shoot, plan } = setup()
    const wrongSignature = createDirectorSession(plan, {
      reviewers: { performance: { id: 'perf', review: () => ({ taskId: 'performance-video-shot-5', agentId: 'someone-else', reviews: [] }) } },
    })
    expect(await asyncCodeOfThrow(() => wrongSignature.review(['performance-video-shot-5'], shoot.evidence)))
      .toBe('INVALID_DIRECTOR_REVIEW')

    const outsideScope = createDirectorSession(plan, {
      reviewers: {
        performance: {
          id: 'perf',
          review: (request) => ({
            taskId: request.task.id,
            agentId: 'perf',
            reviews: [{ shotId: 'video-shot-6', verdict: 'approved' as const, reason: 'x' }],
          }),
        },
      },
    })
    expect(await asyncCodeOfThrow(() => outsideScope.review(['performance-video-shot-5'], shoot.evidence)))
      .toBe('INVALID_DIRECTOR_REVIEW')

    const duplicated = createDirectorSession(plan, {
      reviewers: {
        performance: {
          id: 'perf',
          review: (request) => ({
            taskId: request.task.id,
            agentId: 'perf',
            reviews: [
              { shotId: 'video-shot-5', verdict: 'approved' as const, reason: 'a' },
              { shotId: 'video-shot-5', verdict: 'reshoot' as const, reason: 'b' },
            ],
          }),
        },
      },
    })
    expect(await asyncCodeOfThrow(() => duplicated.review(['performance-video-shot-5'], shoot.evidence)))
      .toBe('INVALID_DIRECTOR_REVIEW')
  })

  it('版本单调递增：派工 +1、记录 +1、改 revision +1', async () => {
    const { shoot, session } = setup()
    expect(session.version).toBe(0)
    session.dispatch(['scene-S1'])
    expect(session.version).toBe(1)
    await session.review(['scene-S1'], shoot.evidence)
    const afterReview = session.version
    expect(afterReview).toBeGreaterThan(1)
    session.applyShotRevision('video-shot-2', 2)
    expect(session.version).toBe(afterReview + 1)
  })
})

describe('DirectorSession — 批准属于镜头版本', () => {
  it('改版只让该镜头的批准失效，其他镜头保留批准', async () => {
    const { shoot, session } = setup()
    await session.review(['scene-S1'], shoot.evidence)
    expect(session.phase('video-shot-2')).toBe('approved')
    session.applyShotRevision('video-shot-2', 2)
    expect(session.phase('video-shot-2')).toBe('pending')
    expect(session.phase('video-shot-1')).toBe('approved')
    expect(session.phase('video-shot-5')).toBe('approved')
  })

  it('派工后镜头改版：旧版本的批准不算数，恢复后仍需复查', async () => {
    const { shoot, session } = setup()
    session.dispatch(['scene-S1'])
    session.applyShotRevision('video-shot-3', 2)
    await session.review(['scene-S1'], shoot.evidence)
    expect(session.phase('video-shot-3')).toBe('pending')
    expect(session.phase('video-shot-4')).toBe('approved')
    expect(session.state.shots['video-shot-3']).toMatchObject({ revision: 2, approvedRevision: 1 })
  })

  it('复查请求只覆盖受影响的镜头，且对已批准的镜头拒绝无意义的重开', async () => {
    const { shoot, session } = setup()
    await session.review(['scene-S1', 'scene-S2', 'scene-S3', 'scene-S4'], shoot.evidence)
    expect(codeOfThrow(() => session.reopen('video-shot-1'))).toBe('INVALID_DIRECTOR_TASK')

    const continuity = await session.review(['continuity-glasses-after-video-shot-5'], shoot.evidence)
    expect(continuity.completed).toHaveLength(1)
    expect(session.phase('video-shot-12')).toBe('reshoot-required')
    const followUps = session.reopen('video-shot-12')
    expect(followUps.map((task) => task.id)).toEqual([
      'scene-S3#reopen-1',
      'continuity-glasses-after-video-shot-5#reopen-1',
    ])
    expect(followUps.every((task) => task.shotIds.length === 1 && task.shotIds[0] === 'video-shot-12')).toBe(true)
    expect(followUps[1]!.expectation).toMatchObject({ feature: 'glasses', state: 'off' })

    // Idempotent while a follow-up is still open: the same orders come back, nothing new is created.
    expect(session.reopen('video-shot-12').map((task) => task.id)).toEqual(followUps.map((task) => task.id))

    const retakeEvidence = {
      ...shoot.evidence,
      'video-shot-12': { artifacts: ['mock://review/shot-12-retake.png'], observations: ['glasses:off'] },
    }
    await session.review(followUps.map((task) => task.id), retakeEvidence)
    expect(session.phase('video-shot-12')).toBe('approved')
    expect(session.approvals().approved).toContain('video-shot-12')
  })

  it('为尚未审查的镜头调用 reopen 时，返回已经覆盖该镜头的开放派工而不是再建一份', async () => {
    const { shoot, session } = setup()
    await session.review(['scene-S1'], shoot.evidence)
    const continuity = await session.review(['continuity-glasses-after-video-shot-5'], shoot.evidence)
    expect(continuity.completed).toHaveLength(1)
    // scene-S3 has not been reviewed yet, so it already covers shot 12.
    expect(session.reopen('video-shot-12').map((task) => task.id)).toEqual(['scene-S3'])
    expect(session.state.followUpTasks).toEqual([])
  })
})
