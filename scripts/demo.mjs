#!/usr/bin/env node
/**
 * Fast launcher for `npm run demo`.
 *
 * Bundles examples/demo.ts (together with its dependencies) once with esbuild — already a dependency
 * of tsup — into `.demo/demo.mjs` and runs it with plain Node. A cold run costs one small esbuild
 * pass; later runs reuse the cached bundle. Self-contained bundling avoids paying the ESM startup
 * cost of @langchain/* on every run, so `npm run demo` stays comfortably under the 5 second budget
 * even on slow disks.
 *
 * Falls back to tsx when esbuild is not available.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const entry = path.join(root, 'examples', 'demo.ts')
const sourceDir = path.join(root, 'src')
const outDir = path.join(root, '.demo')
const outFile = path.join(outDir, 'demo.mjs')

function newestMtimeMs(target) {
  const info = statSync(target)
  if (!info.isDirectory()) return info.mtimeMs
  let newest = info.mtimeMs
  for (const name of readdirSync(target)) {
    const candidate = newestMtimeMs(path.join(target, name))
    if (candidate > newest) newest = candidate
  }
  return newest
}

function bundleIsFresh() {
  if (!existsSync(outFile)) return false
  const bundledAt = statSync(outFile).mtimeMs
  return bundledAt >= newestMtimeMs(entry) && bundledAt >= newestMtimeMs(sourceDir)
}

if (!bundleIsFresh()) {
  try {
    const { build } = await import('esbuild')
    await mkdir(outDir, { recursive: true })
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      minify: true,
      legalComments: 'none',
      banner: {
        js: "import { createRequire as __sgCreateRequire } from 'node:module'; const require = __sgCreateRequire(import.meta.url);",
      },
      outfile: outFile,
      logLevel: 'warning',
    })
  } catch (error) {
    console.error(`[demo] bundling failed (${error instanceof Error ? error.message : String(error)}); falling back to tsx`)
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), entry],
      { stdio: 'inherit' },
    )
    process.exit(result.status ?? 1)
  }
}

// `npm run build` calls this script with --bundle-only so the first `npm run demo` is already warm.
if (process.argv.includes('--bundle-only')) {
  process.exit(0)
}

const demo = await import(pathToFileURL(outFile).href)
// When launched through this script, process.argv[1] points here rather than at the bundle, so the
// bundle's own "am I the entry script?" guard is false — call its exported main() explicitly.
if (typeof demo.main === 'function') {
  await demo.main()
}
