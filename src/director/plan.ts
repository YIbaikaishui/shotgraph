/**
 * Deterministic shoot planning — turns scenes + continuity changes into review work orders.
 *
 * Pure: no clock, randomness, filesystem or network. The same input always yields the same plan,
 * including task ids, so a plan snapshotted in a database still matches the session that resumes
 * against it.
 */
import { ShotgraphError } from '../shared/errors'
import type {
  DirectorContinuityChange,
  DirectorContinuityExpectation,
  DirectorContinuitySpan,
  DirectorScene,
  DirectorShootInput,
  DirectorShootPlan,
  DirectorShotPlan,
  DirectorTask,
} from './types'

export const DIRECTOR_PLAN_TAG = 'shotgraph.director-plan.v1'

interface OrderedShot {
  shotId: string
  sceneId: string
  index: number
}

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ShotgraphError('INVALID_DIRECTOR_PLAN', `${label} must be a non-empty string.`)
  }
  return value.trim()
}

function orderedShots(scenes: DirectorScene[]): OrderedShot[] {
  if (!Array.isArray(scenes) || scenes.length === 0) {
    throw new ShotgraphError('INVALID_DIRECTOR_PLAN', 'planDirectorShoot requires at least one scene.')
  }
  const seenScenes = new Set<string>()
  const seenShots = new Set<string>()
  const shots: OrderedShot[] = []
  for (const scene of scenes) {
    const sceneId = nonEmpty(scene?.id, 'DirectorScene.id')
    if (seenScenes.has(sceneId)) {
      throw new ShotgraphError('INVALID_DIRECTOR_PLAN', `Scene id "${sceneId}" is declared more than once.`)
    }
    seenScenes.add(sceneId)
    if (!Array.isArray(scene.shotIds) || scene.shotIds.length === 0) {
      throw new ShotgraphError('INVALID_DIRECTOR_PLAN', `Scene "${sceneId}" lists no shot ids.`)
    }
    for (const rawShotId of scene.shotIds) {
      const shotId = nonEmpty(rawShotId, `Scene "${sceneId}" shot id`)
      if (seenShots.has(shotId)) {
        throw new ShotgraphError('INVALID_DIRECTOR_PLAN', `Shot id "${shotId}" is declared more than once.`)
      }
      seenShots.add(shotId)
      shots.push({ shotId, sceneId, index: shots.length + 1 })
    }
  }
  return shots
}

function sortedChanges(changes: DirectorContinuityChange[], indexOf: Map<string, number>): DirectorContinuityChange[] {
  const seen = new Set<string>()
  const normalized = changes.map((change) => {
    const shotId = nonEmpty(change?.shotId, 'DirectorContinuityChange.shotId')
    const feature = nonEmpty(change?.feature, 'DirectorContinuityChange.feature')
    const state = nonEmpty(change?.state, 'DirectorContinuityChange.state')
    if (!indexOf.has(shotId)) {
      throw new ShotgraphError('INVALID_DIRECTOR_PLAN', `Continuity change references unknown shot "${shotId}".`)
    }
    const key = `${feature}\u0000${shotId}`
    if (seen.has(key)) {
      throw new ShotgraphError('INVALID_DIRECTOR_PLAN', `Feature "${feature}" changes twice in shot "${shotId}".`)
    }
    seen.add(key)
    return { shotId, feature, state, ...(change.note !== undefined ? { note: change.note } : {}) }
  })
  return normalized.sort((a, b) => (indexOf.get(a.shotId)! - indexOf.get(b.shotId)!)
    || (a.feature < b.feature ? -1 : a.feature > b.feature ? 1 : 0))
}

function performanceBrief(shotId: string, changes: DirectorContinuityChange[]): string {
  const actions = changes.map((change) => `${change.feature} -> ${change.state}`).join(', ')
  return [
    `Review shot ${shotId} as a performance beat: does the visible action carry the change (${actions})`,
    'and does it read on screen without a cut-away explanation?',
    'Return one verdict per shot with the artifact you judged. Without an artifact, return reinspect.',
  ].join(' ')
}

/**
 * Plans the review work for one shoot: one scene review per scene, one continuity review per span
 * between two state changes, and one performance review per change shot. A span only exists when
 * at least one shot sits strictly between the changes, so a change that is never carried forward
 * costs no review work.
 */
export function planDirectorShoot(input: DirectorShootInput): DirectorShootPlan {
  const workflowId = nonEmpty(input?.workflowId, 'planDirectorShoot.workflowId')
  const shots = orderedShots(input.scenes)
  const indexOf = new Map(shots.map((shot) => [shot.shotId, shot.index]))
  const byId = new Map(shots.map((shot) => [shot.shotId, shot]))
  const changes = sortedChanges(input.continuity ?? [], indexOf)

  const expected = new Map<string, Record<string, string>>()
  const spans: DirectorContinuitySpan[] = []
  const features = [...new Set(changes.map((change) => change.feature))].sort()
  for (const feature of features) {
    const track = changes.filter((change) => change.feature === feature)
    for (const [position, change] of track.entries()) {
      const from = indexOf.get(change.shotId)! + 1
      const next = track[position + 1]
      const until = next ? indexOf.get(next.shotId)! - 1 : shots.length
      const covered = shots.filter((shot) => shot.index >= from && shot.index <= until)
      if (covered.length === 0) continue
      const expectation: DirectorContinuityExpectation = {
        feature,
        state: change.state,
        changeShotId: change.shotId,
        ...(next ? { untilShotId: next.shotId } : {}),
      }
      const id = `continuity-${feature}-after-${change.shotId}`
      spans.push({ id, taskId: id, ...expectation, shotIds: covered.map((shot) => shot.shotId) })
      for (const shot of covered) {
        const record = expected.get(shot.shotId) ?? {}
        record[feature] = change.state
        expected.set(shot.shotId, record)
      }
    }
  }

  const tasks: DirectorTask[] = []

  for (const scene of input.scenes) {
    const sceneId = scene.id.trim()
    tasks.push({
      id: `scene-${sceneId}`,
      kind: 'scene-review',
      scopeId: sceneId,
      title: `Scene review — ${scene.title?.trim() || sceneId}`,
      shotIds: shots.filter((shot) => shot.sceneId === sceneId).map((shot) => shot.shotId),
      brief: [
        `Review scene ${sceneId}${scene.title ? ` (${scene.title.trim()})` : ''} as a whole:`,
        'shot order, screen direction and whether each beat is covered by the shots listed.',
        'Return one verdict per shot with the artifact you judged. Without an artifact, return reinspect.',
      ].join(' '),
    })
  }

  for (const span of spans) {
    tasks.push({
      id: span.taskId,
      kind: 'continuity-review',
      scopeId: span.id,
      title: `Continuity — ${span.feature} stays "${span.state}" after shot ${span.changeShotId}`,
      shotIds: span.shotIds,
      brief: [
        `Check that every shot listed keeps ${span.feature} in state "${span.state}"`,
        `set by shot ${span.changeShotId}${span.untilShotId ? ` until shot ${span.untilShotId}` : ''}.`,
        `Each shot's evidence must state ${span.feature}:<state>; a shot without an artifact is reinspect.`,
      ].join(' '),
      expectation: {
        feature: span.feature,
        state: span.state,
        changeShotId: span.changeShotId,
        ...(span.untilShotId ? { untilShotId: span.untilShotId } : {}),
      },
    })
  }

  const performanceShots = [...new Set([
    ...changes.map((change) => change.shotId),
    ...(input.performanceShotIds ?? []).map((shotId) => nonEmpty(shotId, 'performanceShotIds[]')),
  ])]
  for (const shotId of performanceShots) {
    if (!byId.has(shotId)) {
      throw new ShotgraphError('INVALID_DIRECTOR_PLAN', `Performance review references unknown shot "${shotId}".`)
    }
    const shotChanges = changes.filter((change) => change.shotId === shotId)
    tasks.push({
      id: `performance-${shotId}`,
      kind: 'performance-review',
      scopeId: shotId,
      title: shotChanges.length > 0
        ? `Performance — shot ${shotId} performs ${shotChanges.map((change) => `${change.feature} ${change.state}`).join(', ')}`
        : `Performance — shot ${shotId}`,
      shotIds: [shotId],
      brief: shotChanges.length > 0
        ? performanceBrief(shotId, shotChanges)
        : `Review the acting beat of shot ${shotId}: is it performed, or only implied? Return one verdict with the artifact you judged.`,
    })
  }

  const plannedShots: DirectorShotPlan[] = shots.map((shot) => ({
    shotId: shot.shotId,
    sceneId: shot.sceneId,
    index: shot.index,
    revision: 1,
    expected: { ...(expected.get(shot.shotId) ?? {}) },
  }))

  return { workflowId, shots: plannedShots, tasks, spans }
}
