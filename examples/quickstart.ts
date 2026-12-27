/**
 * 30-second quickstart — runs offline as-is, then swap `createMockPorts()` for your real ports.
 *
 *   npx tsx examples/quickstart.ts
 *
 * The same code appears in README.md; it is compile-checked by `npm run typecheck`.
 */
import {
  createShotgraphRunner,
  runQaReworkLoop,
  verifyStoryboardWorkflow,
  type QaNodeRuntime,
  type WorkflowCreatePayload,
  type WorkflowNode,
} from 'shotgraph'
import { createMockPorts } from 'shotgraph/testing'

const USER_ID = 'user-1'
const STORY = '雨夜的天台上，两个多年未见的朋友终于把误会说开。'

// 1) Wire the four ports. `createMockPorts()` is a deterministic offline set; in production pass
//    your own { llm, modelSelection, media, workflow } implementations (see docs/ports.md).
const ports = createMockPorts()
const runner = createShotgraphRunner(ports)

// 2) Plan the storyboard (LangGraph plan machine → plan + model selection).
const plan = await runner.plan({
  userId: USER_ID,
  story: STORY,
  targetDuration: 60,
  aspectRatio: '9:16',
})

// 3) Materialize it into a node graph, persist it and start it (LangGraph create machine).
const started = await runner.createAndStart({
  userId: USER_ID,
  title: plan.title,
  story: STORY,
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
})
const stored = await ports.workflow.get(started.id)
if (!stored) throw new Error('workflow was not persisted')

// 4) Execute the node graph with your renderer, then write results back as runtime evidence.
//    Here every executable node simply reports a placeholder artifact.
async function renderPlaceholderGraph(payload: WorkflowCreatePayload): Promise<Record<string, QaNodeRuntime>> {
  const runtime: Record<string, QaNodeRuntime> = {}
  for (const node of payload.nodes) {
    if (node.type === 'text') continue
    runtime[node.id] = {
      status: 'succeeded',
      outputUrl: node.type === 'compose'
        ? `mock://exports/${node.id}.mp4`
        : `mock://artifacts/${node.id}.bin`,
    }
  }
  return runtime
}

const runtime = await renderPlaceholderGraph(stored.payload)

// 5) Run the deterministic QA gate before you compose or publish.
const report = verifyStoryboardWorkflow({ ...stored.payload, runtime })
console.log(`QA ${report.passed ? 'passed' : 'failed'} — score ${report.score}/100`)
for (const rule of report.rules) {
  console.log(`  ${rule.passed ? '✓' : '✗'} ${rule.ruleId}${rule.skipped ? ' (skipped)' : ''}`)
}

// 6) Optional: bounded verify → rework loop. `rework` receives the failed report and returns a
//    repaired candidate; the loop stops on the first pass and never exceeds maxRounds attempts.
async function renderNode(node: WorkflowNode): Promise<QaNodeRuntime> {
  return {
    status: 'succeeded',
    outputUrl: node.type === 'compose'
      ? `mock://exports/${node.id}.mp4`
      : `mock://artifacts/${node.id}.bin`,
  }
}

const repaired = await runQaReworkLoop({
  initial: { payload: stored.payload, runtime },
  maxRounds: 2,
  verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
  rework: async (candidate, failedReport) => {
    const next: Record<string, QaNodeRuntime> = { ...candidate.runtime }
    for (const issue of failedReport.issues) {
      const node = candidate.payload.nodes.find((item) => item.id === issue.nodeId)
      if (node) next[node.id] = await renderNode(node)
    }
    return { ...candidate, runtime: next }
  },
})
console.log(`rework loop: passed=${repaired.passed}, attempts=${repaired.reworkAttempts}, rounds=${repaired.totalRounds}`)
