import {
  createShotgraphRunner,
  type QaNodeRuntime,
  type ShortDramaCreateInput,
  type ShortDramaPlanResult,
  type ShotgraphRunner,
  type WorkflowCreatePayload,
} from '../src/index'
import { createMockPorts } from '../src/testing'
import type {
  InMemoryWorkflowStore,
  InMemoryWorkflowStoreOptions,
  MockLlmPort,
  MockLlmPortOptions,
  MockMediaPort,
} from '../src/testing'
import { simulateExecution } from '../examples/demo'

export type { QaCandidate } from '../examples/demo'

export const TEST_USER = 'user-1'
export const TEST_STORY = '林小满在夜里的大学宿舍楼门口等陈学长，两人因为一封旧信重逢。'

export interface TestEnv {
  runner: ShotgraphRunner
  store: InMemoryWorkflowStore
  media: MockMediaPort
  llm: MockLlmPort
  modelSelection: ReturnType<typeof createMockPorts>['modelSelection']
}

export function createTestEnv(options: {
  llm?: MockLlmPortOptions
  store?: InMemoryWorkflowStoreOptions
} = {}): TestEnv {
  const ports = createMockPorts({ llm: options.llm, store: options.store })
  return {
    runner: createShotgraphRunner(ports),
    store: ports.workflow,
    media: ports.media,
    llm: ports.llm,
    modelSelection: ports.modelSelection,
  }
}

/** Captures a rejection reason without letting an unexpected resolution pass silently. */
export async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  let rejected = false
  let reason: unknown
  try {
    await promise
  } catch (error) {
    rejected = true
    reason = error
  }
  if (!rejected) {
    throw new Error('Expected the promise to reject, but it resolved')
  }
  return reason
}

export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code)
  }
  return undefined
}

/** Maps a plan result to the create input the way a host application would. */
export function buildOriginalCreateInput(
  plan: ShortDramaPlanResult,
  overrides: Partial<ShortDramaCreateInput> = {},
): ShortDramaCreateInput {
  return {
    userId: TEST_USER,
    title: plan.title,
    story: TEST_STORY,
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

export interface OriginalFixture {
  env: TestEnv
  plan: ShortDramaPlanResult
  payload: WorkflowCreatePayload
  runtime: Record<string, QaNodeRuntime>
  workflowId: string
}

/** Runs the full original path (plan → createAndStart → simulate execution) for QA tests. */
export async function buildOriginalFixture(): Promise<OriginalFixture> {
  const env = createTestEnv()
  const plan = await env.runner.plan({
    userId: TEST_USER,
    story: TEST_STORY,
    targetDuration: 60,
    aspectRatio: '9:16',
  })
  const started = await env.runner.createAndStart(buildOriginalCreateInput(plan))
  const stored = await env.store.get(started.id)
  if (!stored) {
    throw new Error('Fixture workflow was not stored')
  }
  const runtime = await simulateExecution(stored.payload, env.media)
  return { env, plan, payload: stored.payload, runtime, workflowId: started.id }
}
