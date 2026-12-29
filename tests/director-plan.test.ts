/**
 * planDirectorShoot: deterministic scene / continuity / performance work orders for a 20-shot
 * shoot, validation of the shoot description, and the import hygiene of the director module
 * (relative imports only — no unpublished package and no third-party runtime dependency).
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { planDirectorShoot, type DirectorShootInput } from '../src/index'
import { buildDirectorShoot } from '../examples/director-shoot'
import { captureRejection, errorCode } from './helpers'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

function shootInput(): DirectorShootInput {
  return buildDirectorShoot().input
}

describe('planDirectorShoot — 20-shot shoot', () => {
  it('plans every shot in shooting order with its scene and continuity expectation', () => {
    const plan = planDirectorShoot(shootInput())
    expect(plan.workflowId).toBe('wf-director-20')
    expect(plan.shots).toHaveLength(20)
    expect(plan.shots.map((shot) => shot.index)).toEqual(Array.from({ length: 20 }, (_unused, index) => index + 1))
    expect(plan.shots.map((shot) => shot.shotId)).toEqual(Array.from({ length: 20 }, (_unused, index) => `video-shot-${index + 1}`))
    expect(plan.shots[0]).toMatchObject({ sceneId: 'S1', revision: 1, expected: {} })
    expect(plan.shots[4]!.sceneId).toBe('S1')
    expect(plan.shots[5]!.sceneId).toBe('S2')
    expect(plan.shots[11]!.expected).toEqual({ glasses: 'off' })
    expect(plan.shots[17]!.expected).toEqual({})
    expect(plan.shots[18]!.expected).toEqual({ glasses: 'on' })
  })

  it('creates scene, continuity-span and performance orders that cover every shot exactly once per kind', () => {
    const plan = planDirectorShoot(shootInput())
    const byKind = (kind: string) => plan.tasks.filter((task) => task.kind === kind)
    expect(byKind('scene-review').map((task) => task.id)).toEqual(['scene-S1', 'scene-S2', 'scene-S3', 'scene-S4'])
    expect(byKind('continuity-review').map((task) => task.id)).toEqual([
      'continuity-glasses-after-video-shot-5',
      'continuity-glasses-after-video-shot-18',
    ])
    expect(byKind('performance-review').map((task) => task.id)).toEqual([
      'performance-video-shot-5',
      'performance-video-shot-18',
    ])
    expect(plan.tasks.flatMap((task) => task.shotIds)).not.toHaveLength(0)
    for (const task of plan.tasks) {
      expect(task.brief.trim().length).toBeGreaterThan(20)
      expect(task.shotIds.length).toBeGreaterThan(0)
    }
    expect(byKind('scene-review').flatMap((task) => task.shotIds)).toHaveLength(20)
  })

  it('the span between shot 5 and shot 18 is exactly shots 6..17 and carries the expectation', () => {
    const plan = planDirectorShoot(shootInput())
    const span = plan.spans.find((candidate) => candidate.feature === 'glasses' && candidate.changeShotId === 'video-shot-5')
    expect(span).toBeDefined()
    expect(span!.state).toBe('off')
    expect(span!.untilShotId).toBe('video-shot-18')
    expect(span!.shotIds).toHaveLength(12)
    expect(span!.shotIds[0]).toBe('video-shot-6')
    expect(span!.shotIds.at(-1)).toBe('video-shot-17')
    expect(span!.shotIds).toContain('video-shot-12')
    const task = plan.tasks.find((candidate) => candidate.id === span!.taskId)!
    expect(task.kind).toBe('continuity-review')
    expect(task.expectation).toEqual({ feature: 'glasses', state: 'off', changeShotId: 'video-shot-5', untilShotId: 'video-shot-18' })
  })

  it('is deterministic: the same input yields identical ids, spans and briefs', () => {
    const first = planDirectorShoot(shootInput())
    const second = planDirectorShoot(shootInput())
    expect(second).toEqual(first)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('a change with no shot after it is not reviewed, and back-to-back changes create no span', () => {
    const plan = planDirectorShoot({
      workflowId: 'wf-small',
      scenes: [{ id: 'S1', shotIds: ['a', 'b', 'c'] }],
      continuity: [
        { shotId: 'b', feature: 'umbrella', state: 'open' },
        { shotId: 'c', feature: 'umbrella', state: 'closed' },
      ],
    })
    expect(plan.spans).toEqual([])
    expect(plan.tasks.filter((task) => task.kind === 'continuity-review')).toEqual([])
    expect(plan.shots.map((shot) => shot.expected)).toEqual([{}, {}, {}])
  })

  it('keeps independent features apart', () => {
    const plan = planDirectorShoot({
      workflowId: 'wf-two-features',
      scenes: [{ id: 'S1', shotIds: ['a', 'b', 'c', 'd'] }],
      continuity: [
        { shotId: 'a', feature: 'glasses', state: 'off' },
        { shotId: 'b', feature: 'coat', state: 'wet' },
      ],
    })
    expect(plan.shots.map((shot) => shot.expected)).toEqual([
      {},
      { glasses: 'off' },
      { glasses: 'off', coat: 'wet' },
      { glasses: 'off', coat: 'wet' },
    ])
    expect(plan.spans.map((span) => span.feature).sort()).toEqual(['coat', 'glasses'])
  })

  it('adds performance orders for declared beats without inventing continuity', () => {
    const plan = planDirectorShoot({
      workflowId: 'wf-performance',
      scenes: [{ id: 'S1', shotIds: ['a', 'b'] }],
      performanceShotIds: ['b'],
    })
    expect(plan.tasks.map((task) => task.id)).toEqual(['scene-S1', 'performance-b'])
    expect(plan.tasks[1]!.kind).toBe('performance-review')
    expect(plan.tasks[1]!.expectation).toBeUndefined()
  })
})

describe('planDirectorShoot — invalid shoot descriptions', () => {
  it('refuses a duplicated shot id across scenes', async () => {
    const error = await captureRejection(Promise.resolve().then(() => planDirectorShoot({
      workflowId: 'wf-dup',
      scenes: [{ id: 'S1', shotIds: ['a'] }, { id: 'S2', shotIds: ['a'] }],
    })))
    expect(errorCode(error)).toBe('INVALID_DIRECTOR_PLAN')
  })

  it('refuses a duplicated scene id, an empty scene and an empty workflow id', async () => {
    const cases: DirectorShootInput[] = [
      { workflowId: 'wf', scenes: [{ id: 'S1', shotIds: ['a'] }, { id: 'S1', shotIds: ['b'] }] },
      { workflowId: 'wf', scenes: [{ id: 'S1', shotIds: [] }] },
      { workflowId: '', scenes: [{ id: 'S1', shotIds: ['a'] }] },
    ]
    for (const input of cases) {
      const error = await captureRejection(Promise.resolve().then(() => planDirectorShoot(input)))
      expect(errorCode(error)).toBe('INVALID_DIRECTOR_PLAN')
    }
  })

  it('refuses a continuity change naming an unknown shot or changing a feature twice in one shot', async () => {
    const unknown = await captureRejection(Promise.resolve().then(() => planDirectorShoot({
      workflowId: 'wf',
      scenes: [{ id: 'S1', shotIds: ['a'] }],
      continuity: [{ shotId: 'nope', feature: 'glasses', state: 'off' }],
    })))
    expect(errorCode(unknown)).toBe('INVALID_DIRECTOR_PLAN')

    const twice = await captureRejection(Promise.resolve().then(() => planDirectorShoot({
      workflowId: 'wf',
      scenes: [{ id: 'S1', shotIds: ['a', 'b'] }],
      continuity: [
        { shotId: 'a', feature: 'glasses', state: 'off' },
        { shotId: 'a', feature: 'glasses', state: 'on' },
      ],
    })))
    expect(errorCode(twice)).toBe('INVALID_DIRECTOR_PLAN')
  })
})

describe('director module — no unpublished or third-party runtime dependency', () => {
  it('every value import in src/director is relative', () => {
    const directory = path.join(repoRoot, 'src', 'director')
    const files = readdirSync(directory).filter((name) => name.endsWith('.ts'))
    expect(files.sort()).toEqual(['index.ts', 'plan.ts', 'rerun.ts', 'session.ts', 'types.ts'])
    const specifiers: string[] = []
    for (const file of files) {
      const source = readFileSync(path.join(directory, file), 'utf8')
      for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) specifiers.push(match[1]!)
    }
    expect(specifiers.filter((specifier) => !specifier.startsWith('.'))).toEqual([])
  })

  it('the package root re-exports the director API', () => {
    const root = readFileSync(path.join(repoRoot, 'src', 'index.ts'), 'utf8')
    expect(root).toContain("export * from './director/index'")
  })
})
