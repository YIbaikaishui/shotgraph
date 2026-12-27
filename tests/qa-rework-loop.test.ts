/**
 * runQaReworkLoop: bounded verify → rework iteration, early stop on pass, history snapshots,
 * maxRounds enforcement and error handling.
 */
import { describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_QA_REWORK_MAX_ROUNDS,
  runQaReworkLoop,
  verifyStoryboardWorkflow,
  type QaIssue,
  type QaNodeRuntime,
  type QaReport,
  type WorkflowCreatePayload,
} from '../src/index'
import { buildOriginalFixture, captureRejection, type QaCandidate } from './helpers'

function makeReport(passed: boolean, options: { score?: number; issues?: QaIssue[] } = {}): QaReport {
  const issues = options.issues ?? []
  const errors = issues.filter((issue) => issue.severity === 'error').length
  const warnings = issues.filter((issue) => issue.severity === 'warning').length
  return {
    passed,
    score: options.score ?? (passed ? 100 : 60),
    issues,
    rules: [],
    stats: {
      nodes: 0,
      videoNodes: 0,
      imageNodes: 0,
      audioNodes: 0,
      composeNodes: 0,
      errors: passed ? 0 : Math.max(1, errors),
      warnings,
    },
  }
}

const SAMPLE_ISSUE: QaIssue = {
  ruleId: 'video-outputs',
  severity: 'error',
  code: 'video-output-missing',
  message: 'Video node "v1" has no output.',
  suggestion: 'Regenerate the node.',
  nodeId: 'v1',
}

describe('runQaReworkLoop — termination', () => {
  it('首次验证通过：不调用 rework，history 只有一轮', async () => {
    const initial = { id: 'a' }
    const verify = vi.fn(() => makeReport(true))
    const rework = vi.fn((candidate: { id: string }) => candidate)
    const onRound = vi.fn()

    const result = await runQaReworkLoop({ initial, verify, rework, onRound })

    expect(result.passed).toBe(true)
    expect(result.stoppedReason).toBe('passed')
    expect(result.final).toBe(initial)
    expect(result.finalReport).toEqual(makeReport(true))
    expect(result.totalRounds).toBe(1)
    expect(result.reworkAttempts).toBe(0)
    expect(result.error).toBeUndefined()
    expect(verify).toHaveBeenCalledTimes(1)
    expect(verify).toHaveBeenCalledWith(initial, 0)
    expect(rework).not.toHaveBeenCalled()
    expect(onRound).toHaveBeenCalledTimes(1)
    expect(result.history).toEqual([
      { round: 0, candidate: initial, report: makeReport(true), reworkTriggered: false },
    ])
  })

  it('失败一轮后返工通过：中途早停并返回修复后的候选', async () => {
    const broken = { id: 'broken' }
    const fixed = { id: 'fixed' }
    const failing = makeReport(false, { score: 60, issues: [SAMPLE_ISSUE] })
    const passing = makeReport(true)
    const verify = vi.fn((candidate: { id: string }) => (candidate.id === 'fixed' ? passing : failing))
    const rework = vi.fn(() => fixed)
    const seenRounds: number[] = []

    const result = await runQaReworkLoop({
      initial: broken,
      verify,
      rework,
      maxRounds: 5,
      onRound: (entry) => seenRounds.push(entry.round),
    })

    expect(result.passed).toBe(true)
    expect(result.stoppedReason).toBe('passed')
    expect(result.final).toBe(fixed)
    expect(result.finalReport).toBe(passing)
    expect(result.totalRounds).toBe(2)
    expect(result.reworkAttempts).toBe(1)
    expect(rework).toHaveBeenCalledTimes(1)
    expect(rework).toHaveBeenCalledWith(broken, failing, 1)
    expect(verify).toHaveBeenCalledTimes(2)
    expect(verify).toHaveBeenNthCalledWith(1, broken, 0)
    expect(verify).toHaveBeenNthCalledWith(2, fixed, 1)
    expect(seenRounds).toEqual([0, 1])
    expect(result.history).toEqual([
      { round: 0, candidate: broken, report: failing, reworkTriggered: true },
      { round: 1, candidate: fixed, report: passing, reworkTriggered: false },
    ])
  })

  it('连续失败时严格受 maxRounds 约束：rework 恰好调用 maxRounds 次', async () => {
    const candidates = [{ n: 0 }, { n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]
    const verify = vi.fn<(candidate: { n: number }, round: number) => QaReport>(
      (candidate) => makeReport(false, { score: 40 + candidate.n }),
    )
    const rework = vi.fn<(candidate: { n: number }, report: QaReport, round: number) => { n: number }>(
      (candidate, _report, round) => {
        expect(round).toBe(candidate.n + 1)
        return candidates[candidate.n + 1]!
      },
    )

    const result = await runQaReworkLoop({ initial: candidates[0]!, verify, rework, maxRounds: 3 })

    expect(result.passed).toBe(false)
    expect(result.stoppedReason).toBe('max-rounds')
    expect(result.error).toBeUndefined()
    expect(result.reworkAttempts).toBe(3)
    expect(result.totalRounds).toBe(4)
    expect(verify).toHaveBeenCalledTimes(4)
    expect(rework).toHaveBeenCalledTimes(3)
    expect(rework.mock.calls.map((call) => call[2])).toEqual([1, 2, 3])
    expect(verify.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      [candidates[0], 0],
      [candidates[1], 1],
      [candidates[2], 2],
      [candidates[3], 3],
    ])
    expect(result.final).toBe(candidates[3])
    expect(result.finalReport).toEqual(makeReport(false, { score: 43 }))
    expect(result.history).toHaveLength(4)
    expect(result.history.map((entry) => entry.round)).toEqual([0, 1, 2, 3])
    expect(result.history.map((entry) => entry.candidate)).toEqual([candidates[0], candidates[1], candidates[2], candidates[3]])
    expect(result.history.map((entry) => entry.reworkTriggered)).toEqual([true, true, true, false])
    expect(result.history.map((entry) => entry.report.score)).toEqual([40, 41, 42, 43])
  })

  it('maxRounds = 0 时只验证一次，不调用 rework', async () => {
    const verify = vi.fn(() => makeReport(false))
    const rework = vi.fn()

    const result = await runQaReworkLoop({ initial: 'x', verify, rework, maxRounds: 0 })

    expect(result.passed).toBe(false)
    expect(result.stoppedReason).toBe('max-rounds')
    expect(result.totalRounds).toBe(1)
    expect(result.reworkAttempts).toBe(0)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(rework).not.toHaveBeenCalled()
    expect(result.history).toHaveLength(1)
    expect(result.history[0]?.reworkTriggered).toBe(false)
  })

  it('缺省 maxRounds 为 2', async () => {
    expect(DEFAULT_QA_REWORK_MAX_ROUNDS).toBe(2)
    const verify = vi.fn(() => makeReport(false))
    const rework = vi.fn((candidate: string) => `${candidate}!`)

    const result = await runQaReworkLoop({ initial: 'x', verify, rework })

    expect(rework).toHaveBeenCalledTimes(2)
    expect(verify).toHaveBeenCalledTimes(3)
    expect(result.stoppedReason).toBe('max-rounds')
    expect(result.final).toBe('x!!')
    expect(result.reworkAttempts).toBe(2)
  })

  it('负数 maxRounds 收敛为 0；小数向下取整', async () => {
    const verify = vi.fn(() => makeReport(false))
    const rework = vi.fn((candidate: string) => candidate)

    const negative = await runQaReworkLoop({ initial: 'x', verify, rework, maxRounds: -3 })
    expect(negative.stoppedReason).toBe('max-rounds')
    expect(negative.reworkAttempts).toBe(0)
    expect(verify).toHaveBeenCalledTimes(1)

    verify.mockClear()
    const fractional = await runQaReworkLoop({ initial: 'x', verify, rework, maxRounds: 1.9 })
    expect(fractional.reworkAttempts).toBe(1)
    expect(rework).toHaveBeenCalledTimes(1)
  })

  it('达到上限前通过即早停（maxRounds 富余）', async () => {
    const verify = vi.fn((candidate: string) => makeReport(candidate.endsWith('fixed-2')))
    const rework = vi.fn((candidate: string, _report: QaReport, round: number) => `${candidate}->fixed-${round}`)

    const result = await runQaReworkLoop({ initial: 'broken', verify, rework, maxRounds: 10 })

    expect(result.passed).toBe(true)
    expect(result.stoppedReason).toBe('passed')
    expect(result.reworkAttempts).toBe(2)
    expect(result.totalRounds).toBe(3)
    expect(rework).toHaveBeenCalledTimes(2)
    expect(result.history.map((entry) => entry.reworkTriggered)).toEqual([true, true, false])
  })
})

describe('runQaReworkLoop — errors and guard rails', () => {
  it('rework 抛错时捕获并以 rework-error 结束，保留最后一次报告', async () => {
    const initial = { id: 'broken' }
    const failing = makeReport(false, { score: 55, issues: [SAMPLE_ISSUE] })
    const verify = vi.fn(() => failing)
    const rework = vi.fn(() => {
      throw new Error('rework exploded')
    })

    const result = await runQaReworkLoop({ initial, verify, rework, maxRounds: 3 })

    expect(result.passed).toBe(false)
    expect(result.stoppedReason).toBe('rework-error')
    expect(result.error).toBe('rework exploded')
    expect(result.final).toBe(initial)
    expect(result.finalReport).toBe(failing)
    expect(result.reworkAttempts).toBe(1)
    expect(result.totalRounds).toBe(1)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(rework).toHaveBeenCalledTimes(1)
    expect(result.history).toEqual([
      { round: 0, candidate: initial, report: failing, reworkTriggered: false, reworkError: 'rework exploded' },
    ])
  })

  it('rework 抛出非 Error 值时也归一化为字符串错误信息', async () => {
    const result = await runQaReworkLoop({
      initial: 'x',
      verify: () => makeReport(false),
      rework: () => {
        throw 'string failure'
      },
    })

    expect(result.stoppedReason).toBe('rework-error')
    expect(result.error).toBe('string failure')
  })

  it('rework 异步 rejection 同样被捕获', async () => {
    const result = await runQaReworkLoop({
      initial: 'x',
      verify: async () => makeReport(false),
      rework: async () => {
        throw new Error('async boom')
      },
    })

    expect(result.stoppedReason).toBe('rework-error')
    expect(result.error).toBe('async boom')
  })

  it('verify 抛错直接向上传播（编程错误不被吞掉）', async () => {
    const error = await captureRejection(runQaReworkLoop({
      initial: 'x',
      verify: () => {
        throw new Error('verify bug')
      },
      rework: (candidate: string) => candidate,
    }))
    expect((error as Error).message).toBe('verify bug')
  })

  it('非有限 maxRounds 或非函数参数抛 TypeError', async () => {
    const verify = () => makeReport(true)
    const rework = (candidate: string) => candidate

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '2' as unknown as number]) {
      const error = await captureRejection(runQaReworkLoop({ initial: 'x', verify, rework, maxRounds: bad }))
      expect(error).toBeInstanceOf(TypeError)
    }

    const badVerify = await captureRejection(runQaReworkLoop({
      initial: 'x',
      verify: undefined as unknown as () => QaReport,
      rework,
    }))
    expect(badVerify).toBeInstanceOf(TypeError)

    const badRework = await captureRejection(runQaReworkLoop({
      initial: 'x',
      verify,
      rework: null as unknown as (candidate: string) => string,
    }))
    expect(badRework).toBeInstanceOf(TypeError)
  })

  it('每轮 history 保存当轮候选快照，不修改初始对象', async () => {
    const initial = { step: 0, tags: ['a'] }
    const verify = vi.fn((candidate: { step: number }) => makeReport(candidate.step >= 2))
    const rework = vi.fn((candidate: { step: number; tags: string[] }, _report: QaReport, round: number) => ({
      step: candidate.step + 1,
      tags: [...candidate.tags, `r${round}`],
    }))

    const result = await runQaReworkLoop({ initial, verify, rework, maxRounds: 3 })

    expect(result.passed).toBe(true)
    expect(initial).toEqual({ step: 0, tags: ['a'] })
    expect(result.history.map((entry) => entry.candidate)).toEqual([
      { step: 0, tags: ['a'] },
      { step: 1, tags: ['a', 'r1'] },
      { step: 2, tags: ['a', 'r1', 'r2'] },
    ])
    expect(result.final).toBe(result.history[2]?.candidate)
    expect(result.final).toEqual({ step: 2, tags: ['a', 'r1', 'r2'] })
  })
})

describe('runQaReworkLoop — integration with verifyStoryboardWorkflow', () => {
  it('真实 QA 验证器：注入失败镜头 → 自动返工修复 → 第二轮通过', async () => {
    const fixture = await buildOriginalFixture()
    const payload: WorkflowCreatePayload = fixture.payload
    const brokenRuntime: Record<string, QaNodeRuntime> = {
      ...fixture.runtime,
      'video-shot-5': { status: 'failed', error: 'mock render timeout' },
    }
    const reworkCalls: number[] = []

    const result = await runQaReworkLoop<QaCandidate>({
      initial: { payload, runtime: brokenRuntime },
      maxRounds: 2,
      verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
      rework: (candidate, report, round) => {
        reworkCalls.push(round)
        const nextRuntime: Record<string, QaNodeRuntime> = { ...candidate.runtime }
        for (const issue of report.issues) {
          if (issue.nodeId === 'video-shot-5' && issue.ruleId !== 'compose-graph') {
            nextRuntime['video-shot-5'] = { status: 'succeeded', outputUrl: 'mock://clips/repaired-video-shot-5.mp4' }
          }
        }
        nextRuntime['compose-final'] = { status: 'succeeded', outputUrl: 'mock://exports/repaired-final.mp4' }
        return { ...candidate, runtime: nextRuntime }
      },
    })

    expect(reworkCalls).toEqual([1])
    expect(result.passed).toBe(true)
    expect(result.stoppedReason).toBe('passed')
    expect(result.reworkAttempts).toBe(1)
    expect(result.totalRounds).toBe(2)
    expect(result.finalReport.score).toBe(100)
    expect(result.finalReport.passed).toBe(true)
    expect(result.final.runtime['video-shot-5']?.status).toBe('succeeded')
    // The original (broken) runtime object was not mutated.
    expect(brokenRuntime['video-shot-5']?.status).toBe('failed')

    const [round0, round1] = result.history
    expect(round0?.round).toBe(0)
    expect(round0?.report.passed).toBe(false)
    expect(round0?.report.score).toBe(40)
    expect(round0?.report.stats.errors).toBe(3)
    expect(round0?.report.issues.map((issue) => issue.code).sort()).toEqual([
      'compose-input-not-ready',
      'runtime-status-failed',
      'video-output-missing',
    ])
    expect(round0?.reworkTriggered).toBe(true)
    expect(round1?.round).toBe(1)
    expect(round1?.report.passed).toBe(true)
    expect(round1?.report.score).toBe(100)
    expect(round1?.reworkTriggered).toBe(false)
    expect(round1?.candidate).toBe(result.final)
  })

  it('真实 QA 验证器：无效返工在上限处停止并返回最终失败报告', async () => {
    const fixture = await buildOriginalFixture()
    const brokenRuntime: Record<string, QaNodeRuntime> = {
      ...fixture.runtime,
      'video-shot-2': { status: 'failed', error: 'still broken' },
    }
    const verify = vi.fn((candidate: QaCandidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }))
    const rework = vi.fn((candidate: QaCandidate) => candidate)

    const result = await runQaReworkLoop<QaCandidate>({
      initial: { payload: fixture.payload, runtime: brokenRuntime },
      maxRounds: 1,
      verify,
      rework,
    })

    expect(result.passed).toBe(false)
    expect(result.stoppedReason).toBe('max-rounds')
    expect(result.reworkAttempts).toBe(1)
    expect(result.totalRounds).toBe(2)
    expect(verify).toHaveBeenCalledTimes(2)
    expect(rework).toHaveBeenCalledTimes(1)
    expect(result.finalReport.passed).toBe(false)
    expect(result.finalReport.score).toBe(40)
    expect(result.history.map((entry) => entry.report.passed)).toEqual([false, false])
    expect(result.history.map((entry) => entry.reworkTriggered)).toEqual([true, false])
  })
})
