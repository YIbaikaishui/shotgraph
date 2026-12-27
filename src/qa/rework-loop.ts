import type { QaReport } from './types'

export const DEFAULT_QA_REWORK_MAX_ROUNDS = 2

export interface QaReworkLoopOptions<T> {
  /** Candidate handed to the first verification round. */
  initial: T
  /** Deterministic verifier; called once per round with the candidate and the 0-based round index. */
  verify: (candidate: T, round: number) => QaReport | Promise<QaReport>
  /**
   * Produces a repaired candidate from a failed verification.
   * `round` is the 1-based rework attempt number (1..maxRounds).
   * Never called after a passing report and never more than `maxRounds` times.
   */
  rework: (candidate: T, report: QaReport, round: number) => T | Promise<T>
  /** Maximum number of rework attempts. Default 2. Non-finite values throw; negative values clamp to 0. */
  maxRounds?: number
  /** Optional observer invoked after each verification round completes. */
  onRound?: (entry: QaReworkHistoryEntry<T>) => void
}

export interface QaReworkHistoryEntry<T> {
  /** 0 = initial verification; N = verification of the candidate returned by rework attempt N. */
  round: number
  /** The exact candidate that was verified in this round. */
  candidate: T
  report: QaReport
  /** True when this round failed and a rework attempt was subsequently started. */
  reworkTriggered: boolean
  /** Set when the rework attempt for this round threw; the loop ends immediately. */
  reworkError?: string
}

export type QaReworkStopReason = 'passed' | 'max-rounds' | 'rework-error'

export interface QaReworkLoopResult<T> {
  passed: boolean
  /** Best candidate reached: the passing candidate, or the last candidate after the final rework. */
  final: T
  /** Report of the last verification round. */
  finalReport: QaReport
  /** Number of verification rounds executed (1 + rework attempts that produced a candidate). */
  totalRounds: number
  /** Number of rework invocations started (<= maxRounds). */
  reworkAttempts: number
  stoppedReason: QaReworkStopReason
  history: QaReworkHistoryEntry<T>[]
  /** Error message when `stoppedReason === 'rework-error'`. */
  error?: string
}

/**
 * Runs verify → rework until the report passes or `maxRounds` rework attempts have been spent.
 *
 * - Stops early as soon as `report.passed` is true (rework is never called after a pass).
 * - `rework` is invoked at most `maxRounds` times; `verify` runs at most `maxRounds + 1` times.
 * - A throwing `verify` propagates (it is a programming error); a throwing `rework` is captured
 *   and reported with `stoppedReason: 'rework-error'`, keeping the last report.
 */
export async function runQaReworkLoop<T>(
  options: QaReworkLoopOptions<T>,
): Promise<QaReworkLoopResult<T>> {
  const { initial, verify, rework, onRound } = options
  if (typeof verify !== 'function' || typeof rework !== 'function') {
    throw new TypeError('runQaReworkLoop: verify and rework must be functions.')
  }

  const rawMaxRounds = options.maxRounds ?? DEFAULT_QA_REWORK_MAX_ROUNDS
  if (typeof rawMaxRounds !== 'number' || !Number.isFinite(rawMaxRounds)) {
    throw new TypeError('runQaReworkLoop: maxRounds must be a finite number.')
  }
  const maxRounds = Math.max(0, Math.floor(rawMaxRounds))

  const history: QaReworkHistoryEntry<T>[] = []
  let candidate = initial
  let reworkAttempts = 0

  const record = (round: number, report: QaReport, reworkTriggered: boolean, reworkError?: string): void => {
    const entry: QaReworkHistoryEntry<T> = { round, candidate, report, reworkTriggered }
    if (reworkError !== undefined) {
      entry.reworkError = reworkError
    }
    history.push(entry)
    onRound?.(entry)
  }

  for (let round = 0; ; round += 1) {
    const report = await verify(candidate, round)

    if (report.passed) {
      record(round, report, false)
      return {
        passed: true,
        final: candidate,
        finalReport: report,
        totalRounds: history.length,
        reworkAttempts,
        stoppedReason: 'passed',
        history,
      }
    }

    if (round >= maxRounds) {
      record(round, report, false)
      return {
        passed: false,
        final: candidate,
        finalReport: report,
        totalRounds: history.length,
        reworkAttempts,
        stoppedReason: 'max-rounds',
        history,
      }
    }

    reworkAttempts += 1
    let next: T
    try {
      next = await rework(candidate, report, round + 1)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      record(round, report, false, message)
      return {
        passed: false,
        final: candidate,
        finalReport: report,
        totalRounds: history.length,
        reworkAttempts,
        stoppedReason: 'rework-error',
        history,
        error: message,
      }
    }

    record(round, report, true)
    candidate = next
  }
}
