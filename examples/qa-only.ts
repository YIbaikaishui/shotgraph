/**
 * QA-only gate — verifies stored workflows with no LLM, no network and no extra dependencies.
 *
 *   npm run demo                    # writes tmp/demo/*.workflow.json (+ original.attempt.json)
 *   npx tsx examples/qa-only.ts     # gates every stored workflow, exit code 0 / 1 / 2
 *   npx tsx examples/qa-only.ts <dir>
 *   npx tsx examples/qa-only.ts <dir> --attempts   # also gate against recorded attempt history
 *
 * Imports `shotgraph/qa` rather than the package root: that entry point has no LangGraph or zod at
 * runtime, so a CI job or a standalone QA worker can gate artifacts without the orchestration stack.
 *
 * Default (static) mode: verifies each `<mode>.workflow.json` payload exactly as stored. Rules 1
 * (`video-outputs`) and 2 (`execution-status`) are reported as skipped warnings; recorded attempt
 * files sitting next to the workflows are NOT consulted, so `npm run demo` followed by this gate
 * keeps its original result (4/4 demo workflows pass, exit 0).
 *
 * Explicit attempt mode (`--attempts`): for every `<mode>.workflow.json` the sibling
 * `<mode>.attempt.json` is read and its recorded nodes become the `runtime` evidence, so rules 1,
 * 2 and the runtime half of rule 5 are evaluated against what actually ran. A missing attempt file
 * is not invented — that workflow is simply verified in static mode; an attempt file that exists
 * but cannot be read or parsed fails the gate (never silently ignored). A recorded failed node
 * fails its workflow and the process exits 1.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { verifyStoryboardWorkflow, type QaAttempt, type QaWorkflowSnapshot } from 'shotgraph/qa'
import { parseAttemptFile, snapshotFromStored, type StoredWorkflowFile } from '../src/qa/cli-plan'

interface GateTarget {
  name: string
  stored: StoredWorkflowFile
  attempt?: QaAttempt
  attemptNote?: string
}

function parseArgs(argv: string[]): { directory: string; withAttempts: boolean } {
  let directory: string | undefined
  let withAttempts = false
  for (const arg of argv) {
    if (arg === '--attempts') {
      withAttempts = true
    } else if (arg === '--') {
      continue
    } else if (arg.startsWith('--')) {
      console.error(`Unknown option ${arg}. Usage: qa-only.ts [dir] [--attempts]`)
      process.exit(2)
    } else if (directory === undefined) {
      directory = arg
    } else {
      console.error(`Unexpected argument ${arg}. Usage: qa-only.ts [dir] [--attempts]`)
      process.exit(2)
    }
  }
  return { directory: path.resolve(directory ?? 'tmp/demo'), withAttempts }
}

const options = parseArgs(process.argv.slice(2))
const directory = options.directory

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
    const target: GateTarget = { name, stored: {} }
    try {
      target.stored = JSON.parse(await readFile(path.join(directory, name), 'utf8')) as StoredWorkflowFile
    } catch (error) {
      console.error(`✗ ${name}: unreadable stored workflow (${error instanceof Error ? error.message : String(error)})`)
      failed += 1
      continue
    }
    if (!isSnapshot(target.stored.payload)) {
      console.error(`✗ ${name}: not a stored workflow (missing payload.nodes / payload.edges)`)
      failed += 1
      continue
    }

    // Attempt history is opt-in: the default static gate never reads *.attempt.json, so a failed
    // history recorded by the demo rework loop does not turn the stored-workflow check red.
    let attempt: QaAttempt | undefined
    let attemptNote = ''
    if (options.withAttempts) {
      const attemptPath = path.join(directory, name.replace(/\.workflow\.json$/, '.attempt.json'))
      try {
        const text = await readFile(attemptPath, 'utf8')
        attempt = parseAttemptFile(text, path.basename(attemptPath))
        attemptNote = `  [attempt: ${attempt.runId} on ${attempt.workflowId}]`
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error(`✗ ${name}: unreadable attempt evidence ${path.basename(attemptPath)} (${error instanceof Error ? error.message : String(error)})`)
          failed += 1
          continue
        }
      }
    }

    const snapshot = snapshotFromStored(target.stored, attempt).snapshot
    const report = verifyStoryboardWorkflow(snapshot)
    const skipped = report.rules.filter((rule) => rule.skipped).map((rule) => rule.ruleId)
    const detail = report.issues.length === 0
      ? 'no issues'
      : report.issues
        .map((issue) => `${issue.code}${issue.nodeId ? ` (${issue.nodeId})` : ''}`)
        .join(', ')
    const label = target.stored.id ?? target.stored.title ?? '-'
    console.log(
      `${report.passed ? '✓' : '✗'} ${name.padEnd(36)} ${String(label).padEnd(10)} `
      + `QA ${report.score}/100  ${detail}`
      + (skipped.length > 0 ? `  [skipped: ${skipped.join(', ')}]` : '')
      + attemptNote,
    )
    if (!report.passed) failed += 1
  }

  console.log(`\n${names.length - failed}/${names.length} workflows passed the QA gate.`)
  return failed === 0 ? 0 : 1
}

process.exitCode = await gate()
