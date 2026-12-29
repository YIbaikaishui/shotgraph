/**
 * Offline replay planner — answers "what must I run again, and what may I keep?" for one stored
 * workflow and one recorded attempt, with no LLM, network, ffmpeg or extra dependencies.
 *
 *   npm run demo                                        # writes tmp/demo/*.workflow.json + original.attempt.json
 *   npx tsx examples/replay-shot.ts tmp/demo            # plan the recorded failed video-shot-5 attempt
 *   npx tsx examples/replay-shot.ts <dir> [workflow] [attempt] [--never]
 *
 * It reads the stored workflow and optional attempt (default `<dir>/original.attempt.json`) and
 * prints the plan; it never writes the workflow, the attempt or any artifact. Exit codes:
 *   0 = plan is valid (informational; rerun[] lists work the host must still perform),
 *   1 = plan is blocked (valid: false) — fix the graph/report before running anything,
 *   2 = artifacts missing or unreadable.
 *
 * `--never` forces every executable node to rerun. `--same-inputs` is the default reuse policy.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { ShotgraphError, verifyStoryboardWorkflow, type QaReusePolicy } from 'shotgraph/qa'
import {
  formatRerunPlan,
  parseAttemptFile,
  planStoredWorkflow,
  snapshotFromStored,
  type StoredWorkflowFile,
} from '../src/qa/cli-plan'

interface CliArgs {
  directory: string
  workflowName?: string
  attemptName?: string
  reusePolicy: QaReusePolicy
}

function parseArgs(argv: string[]): CliArgs {
  const positional: string[] = []
  let reusePolicy: QaReusePolicy = 'same-inputs'
  for (const arg of argv) {
    if (arg === '--never') reusePolicy = 'never'
    else if (arg === '--same-inputs') reusePolicy = 'same-inputs'
    else positional.push(arg)
  }
  const directory = path.resolve(positional[0] ?? 'tmp/demo')
  return { directory, workflowName: positional[1], attemptName: positional[2], reusePolicy }
}

async function readJsonFile(file: string, label: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    throw new ShotgraphError('INVALID_QA_TARGET', `${label} not found at ${file}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new ShotgraphError('INVALID_QA_TARGET', `${label} at ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function run(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  let workflowFile: string
  let attemptFile: string
  if (args.workflowName) {
    workflowFile = path.resolve(args.directory, args.workflowName)
    const base = path.basename(args.workflowName).replace(/\.workflow\.json$/, '').replace(/\.json$/, '')
    attemptFile = path.resolve(args.directory, args.attemptName ?? `${base}.attempt.json`)
  } else {
    let entries: string[]
    try {
      entries = (await readdir(args.directory)).filter((name) => name.endsWith('.workflow.json')).sort()
    } catch {
      console.error(`No workflow directory at ${args.directory}. Run "npm run demo" first.`)
      return 2
    }
    if (entries.length === 0) {
      console.error(`No *.workflow.json files in ${args.directory}. Run "npm run demo" first.`)
      return 2
    }
    workflowFile = path.join(args.directory, entries[0]!)
    attemptFile = args.attemptName
      ? path.resolve(args.directory, args.attemptName)
      : path.join(args.directory, `${entries[0]!.replace(/\.workflow\.json$/, '')}.attempt.json`)
  }

  const stored = await readJsonFile(workflowFile, 'stored workflow') as StoredWorkflowFile
  if (!stored || typeof stored !== 'object' || !stored.payload) {
    throw new ShotgraphError('INVALID_QA_TARGET', `${workflowFile} is not a stored workflow (missing payload).`)
  }
  const attempt = parseAttemptFile(await readFile(attemptFile, 'utf8'), path.basename(attemptFile))

  // 1) Judge the recorded attempt with the deterministic five-rule QA gate (nodes as runtime).
  const report = verifyStoryboardWorkflow(snapshotFromStored(stored, attempt).snapshot)
  // 2) Plan the selective rerun from that report and the recorded attempt only.
  const plan = planStoredWorkflow(stored, attempt, report, { reusePolicy: args.reusePolicy })

  console.log(`Workflow: ${workflowFile}`)
  console.log(`Attempt:  ${attemptFile}`)
  console.log(`QA on recorded attempt: ${report.passed ? 'passed' : 'failed'} (${report.score}/100, ${report.stats.errors} error(s), ${report.stats.warnings} warning(s))`)
  for (const issue of report.issues.filter((entry) => entry.severity === 'error')) {
    console.log(`  error [${issue.code}]${issue.nodeId ? ` (${issue.nodeId})` : ''}: ${issue.message}`)
  }
  console.log(formatRerunPlan(plan))
  console.log('Note: reuse is an input-fingerprint decision, not proof of identical outputs or reachability; this command writes nothing.')
  return plan.valid ? 0 : 1
}

run().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    console.error(error instanceof ShotgraphError ? `${error.code}: ${error.message}` : `${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  },
)
