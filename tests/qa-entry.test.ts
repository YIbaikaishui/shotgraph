/**
 * `shotgraph/qa` entry — the QA gate must behave identically to the root export, but its runtime
 * import closure must stay free of LangGraph / zod so a QA worker or CI job can load it alone.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

import * as qaEntry from '../src/qa/index'
import {
  DEFAULT_QA_OPTIONS,
  QA_RULES,
  ShotgraphError as RootShotgraphError,
  nodeFingerprint as nodeFingerprintFromRoot,
  planWorkflowRerun as planFromRoot,
  verifyStoryboardWorkflow as verifyFromRoot,
  type QaNodeRuntime,
  type QaWorkflowSnapshot,
  type WorkflowCreatePayload,
} from '../src/index'
import { buildOriginalFixture, type OriginalFixture } from './helpers'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

let fixture: OriginalFixture

beforeAll(async () => {
  fixture = await buildOriginalFixture()
})

function stripTypeOnlyImports(source: string): string {
  return source
    .replace(/^[ \t]*import\s+type\s[\s\S]*?from\s*['"][^'"]+['"]\s*;?[ \t]*$/gm, '')
    .replace(/^[ \t]*export\s+type\s[\s\S]*?from\s*['"][^'"]+['"]\s*;?[ \t]*$/gm, '')
}

function resolveSpecifier(specifier: string, fromFile: string): string {
  const base = specifier.startsWith('.') ? path.resolve(path.dirname(fromFile), specifier) : specifier
  for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts')]) {
    try {
      readFileSync(candidate)
      return candidate
    } catch {
      // try the next candidate
    }
  }
  throw new Error(`Cannot resolve ${specifier} from ${fromFile}`)
}

/** Value imports (type-only imports erased) reached from a source entry point. */
function valueImportClosure(entryFile: string): { files: string[]; bareSpecifiers: string[] } {
  const visited = new Set<string>()
  const bareSpecifiers = new Set<string>()
  const visit = (file: string): void => {
    if (visited.has(file)) return
    visited.add(file)
    const source = stripTypeOnlyImports(readFileSync(file, 'utf8'))
    const specifierPattern = /(?:^|\n)[ \t]*(?:import|export)\b(?!\s+type\b)[^;]*?\bfrom\s*['"]([^'"]+)['"]/g
    for (const match of source.matchAll(specifierPattern)) {
      const specifier = match[1]!
      if (specifier.startsWith('node:') || (!specifier.startsWith('.') && !path.isAbsolute(specifier))) {
        if (!specifier.startsWith('.')) bareSpecifiers.add(specifier)
        continue
      }
      visit(resolveSpecifier(specifier, file))
    }
  }
  visit(entryFile)
  return {
    files: [...visited].map((file) => path.relative(repoRoot, file)).sort(),
    bareSpecifiers: [...bareSpecifiers].sort(),
  }
}

function snapshotWithRuntime(): QaWorkflowSnapshot {
  return structuredClone({ ...fixture.payload, runtime: fixture.runtime })
}

describe('shotgraph/qa entry — behaviour parity with the root export', () => {
  it('导出同一组函数与常量', () => {
    expect(qaEntry.verifyStoryboardWorkflow).toBe(verifyFromRoot)
    expect(qaEntry.runQaReworkLoop).toBeDefined()
    expect(qaEntry.QA_RULES).toEqual(QA_RULES)
    expect(qaEntry.DEFAULT_QA_OPTIONS).toEqual(DEFAULT_QA_OPTIONS)
    expect(qaEntry.DEFAULT_QA_REWORK_MAX_ROUNDS).toBe(2)
  })

  it('同一 snapshot + runtime 的 QaReport 与根入口逐字段一致', () => {
    const snapshot = snapshotWithRuntime()
    expect(qaEntry.verifyStoryboardWorkflow(snapshot)).toEqual(verifyFromRoot(snapshot))
    expect(qaEntry.verifyStoryboardWorkflow(snapshot).passed).toBe(true)

    const staticReport = qaEntry.verifyStoryboardWorkflow(fixture.payload)
    expect(staticReport).toEqual(verifyFromRoot(fixture.payload))
    expect(staticReport.passed).toBe(true)
    expect(staticReport.score).toBe(90)
  })

  it('错误语义一致：空 snapshot 抛 INVALID_QA_TARGET 的 ShotgraphError', () => {
    expect(qaEntry.ShotgraphError).toBe(RootShotgraphError)
    for (const verify of [qaEntry.verifyStoryboardWorkflow, verifyFromRoot]) {
      try {
        verify({} as QaWorkflowSnapshot)
        throw new Error('expected a throw')
      } catch (error) {
        expect(error).toBeInstanceOf(qaEntry.ShotgraphError)
        expect((error as InstanceType<typeof qaEntry.ShotgraphError>).code).toBe('INVALID_QA_TARGET')
      }
    }
  })

  it('QA 入口的运行时 import 闭包不含任何第三方包（无 LangGraph / zod）', () => {
    const closure = valueImportClosure(path.join(repoRoot, 'src', 'qa', 'index.ts'))
    expect(closure.bareSpecifiers).toEqual(['node:crypto'])
    expect(closure.files).toEqual([
      path.join('src', 'qa', 'index.ts'),
      path.join('src', 'qa', 'rerun-plan.ts'),
      path.join('src', 'qa', 'rework-loop.ts'),
      path.join('src', 'qa', 'verify.ts'),
      path.join('src', 'shared', 'errors.ts'),
      path.join('src', 'shared', 'prompt-options.ts'),
      path.join('src', 'shared', 'storyboard-helpers.ts'),
    ].sort())
  })
})

describe('package manifests expose the qa subpath', () => {
  interface Manifest {
    exports: Record<string, { import: Record<string, string>; require: Record<string, string> } | string>
    files: string[]
  }

  const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as Manifest
  const tsupConfig = readFileSync(path.join(repoRoot, 'tsup.config.ts'), 'utf8')

  it('exports["./qa"] 指向 dist/qa.{js,cjs,d.ts,d.cts}', () => {
    expect(manifest.exports['./qa']).toEqual({
      import: { types: './dist/qa.d.ts', default: './dist/qa.js' },
      require: { types: './dist/qa.d.cts', default: './dist/qa.cjs' },
    })
    expect(manifest.files).toContain('dist')
  })

  it('tsup 构建 qa 入口，tsconfig 解析 shotgraph/qa 自引用', () => {
    expect(tsupConfig).toContain("qa: 'src/qa/index.ts'")
    const tsconfig = JSON.parse(readFileSync(path.join(repoRoot, 'tsconfig.json'), 'utf8')) as {
      compilerOptions: { paths: Record<string, string[]> }
    }
    expect(tsconfig.compilerOptions.paths['shotgraph/qa']).toEqual(['./src/qa/index.ts'])
  })

  it('examples/qa-only.ts 用 shotgraph/qa 而非根入口，且不引入额外依赖', () => {
    const source = readFileSync(path.join(repoRoot, 'examples', 'qa-only.ts'), 'utf8')
    expect(source).toContain("from 'shotgraph/qa'")
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    expect(imports.sort()).toEqual(['../src/qa/cli-plan', 'node:fs/promises', 'node:path', 'shotgraph/qa'])
  })

  it('examples/replay-shot.ts 只用 shotgraph/qa、本地 QA 辅助与 node 内置模块', () => {
    const source = readFileSync(path.join(repoRoot, 'examples', 'replay-shot.ts'), 'utf8')
    expect(source).toContain("from 'shotgraph/qa'")
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    expect(imports.sort()).toEqual(['../src/qa/cli-plan', 'node:fs/promises', 'node:path', 'shotgraph/qa'])
  })
})

describe('shotgraph/qa entry — rerun planner parity', () => {
  it('根入口与 qa 子路径导出同一对规划函数', () => {
    expect(qaEntry.nodeFingerprint).toBe(nodeFingerprintFromRoot)
    expect(qaEntry.planWorkflowRerun).toBe(planFromRoot)
    const attempt = {
      runId: 'entry-1',
      workflowId: fixture.workflowId,
      nodes: {
        'video-shot-1': {
          ...fixture.runtime['video-shot-1']!,
          fingerprint: qaEntry.nodeFingerprint(fixture.payload, 'video-shot-1'),
        },
      },
    }
    const fromQa = qaEntry.planWorkflowRerun(fixture.payload, attempt)
    const fromRoot = planFromRoot(fixture.payload, attempt)
    expect(fromQa).toEqual(fromRoot)
    const shot1 = fromQa.nodes.find((node) => node.nodeId === 'video-shot-1')
    const shot5 = fromQa.nodes.find((node) => node.nodeId === 'video-shot-5')
    expect(shot1?.action).toBe('rerun')
    expect(shot1?.reasons).toContain('upstream-rerun')
    expect(shot5?.action).toBe('rerun')
    expect(shot5?.reasons).toContain('runtime-missing')
    expect(fromQa.reuse).toEqual([])
    expect(fromQa.rerun).toEqual(fromQa.nodes.map((node) => node.nodeId))
    expect(fromQa.rerun).toContain('compose-final')
    expect(fromQa.rerun).toContain('video-shot-5')
  })
})

describe('QaNodeRuntime re-export', () => {
  it('qa 入口导出的类型可用于运行时证据（编译期检查）', () => {
    const runtime: Record<string, QaNodeRuntime> = {
      'video-shot-1': { status: 'succeeded', outputUrl: 'mock://clips/a.mp4' },
    }
    const payload: WorkflowCreatePayload = fixture.payload
    expect(qaEntry.verifyStoryboardWorkflow({ ...payload, runtime }).stats.videoNodes).toBeGreaterThan(0)
  })
})
