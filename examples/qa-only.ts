/**
 * QA-only gate — verifies stored workflows with no LLM, no network and no extra dependencies.
 *
 *   npm run demo                    # writes tmp/demo/*.workflow.json (offline demo)
 *   npx tsx examples/qa-only.ts     # gates every stored workflow, exit code 0 / 1
 *   npx tsx examples/qa-only.ts <dir>
 *
 * Imports `shotgraph/qa` rather than the package root: that entry point has no LangGraph or zod at
 * runtime, so a CI job or a standalone QA worker can gate artifacts without the orchestration stack.
 *
 * Static mode: rules 1 (`video-outputs`) and 2 (`execution-status`) are reported as skipped
 * warnings. Attach your executor's `runtime` evidence to the snapshot to evaluate them.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { verifyStoryboardWorkflow, type QaWorkflowSnapshot } from 'shotgraph/qa'

interface StoredWorkflowFile {
  id?: string
  title?: string
  payload?: QaWorkflowSnapshot
}

const directory = path.resolve(process.argv[2] ?? 'tmp/demo')

function isSnapshot(value: unknown): value is QaWorkflowSnapshot {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { nodes?: unknown; edges?: unknown }
  return Array.isArray(candidate.nodes) && Array.isArray(candidate.edges)
}

async function gate(): Promise<number> {
  let names: string[]
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith('.workflow.json')).sort()
  } catch {
    console.error(`No workflow directory at ${directory}. Run "npm run demo" first.`)
    return 2
  }
  if (names.length === 0) {
    console.error(`No *.workflow.json files in ${directory}. Run "npm run demo" first.`)
    return 2
  }

  let failed = 0
  for (const name of names) {
    const stored = JSON.parse(
      await readFile(path.join(directory, name), 'utf8'),
    ) as StoredWorkflowFile
    if (!isSnapshot(stored.payload)) {
      console.error(`✗ ${name}: not a stored workflow (missing payload.nodes / payload.edges)`)
      failed += 1
      continue
    }

    const report = verifyStoryboardWorkflow(stored.payload)
    const skipped = report.rules.filter((rule) => rule.skipped).map((rule) => rule.ruleId)
    const detail = report.issues.length === 0
      ? 'no issues'
      : report.issues
        .map((issue) => `${issue.code}${issue.nodeId ? ` (${issue.nodeId})` : ''}`)
        .join(', ')
    const label = stored.id ?? stored.title ?? '-'
    console.log(
      `${report.passed ? '✓' : '✗'} ${name.padEnd(36)} ${String(label).padEnd(10)} `
      + `QA ${report.score}/100  ${detail}`
      + (skipped.length > 0 ? `  [skipped: ${skipped.join(', ')}]` : ''),
    )
    if (!report.passed) failed += 1
  }

  console.log(`\n${names.length - failed}/${names.length} workflows passed the QA gate.`)
  return failed === 0 ? 0 : 1
}

process.exitCode = await gate()
