import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type {
  LlmPort,
  MediaPort,
  MediaSegmentInput,
  MediaSegmentOutput,
  ModelSelectionPort,
  ShotgraphPorts,
  StoredWorkflow,
  VideoProbeResult,
  WorkflowCreateResult,
  WorkflowListFilter,
  WorkflowStorePort,
} from './types'
import type { LlmMessage, StartedWorkflowSummary } from '../shared/base-types'
import { ShotgraphError } from '../shared/errors'
import type {
  ShortDramaStoryboardModelSelectionInput,
  StoryboardSelectedModelOption,
  StoryboardShotModelPlan,
  StoryboardVideoPlanResult,
} from '../short-drama/types'
import type { WorkflowCreatePayload } from '../shared/workflow-types'

// ---------------------------------------------------------------------------
// defaultModelSelector
// ---------------------------------------------------------------------------

export type ModelCatalogEntry = StoryboardSelectedModelOption

export interface DefaultModelSelectorOptions {
  /** Candidate models. Defaults to {@link DEFAULT_MODEL_CATALOG}. */
  catalog?: ModelCatalogEntry[]
  /** Model used when the caller does not pin `selectedModel`. Defaults to the first catalog entry. */
  defaultModel?: string
  /** Simulated account balance used for `hasEnoughBalance`. Defaults to 1000. */
  balance?: number
  /** Allowed values for `preferredVideoResolution`. When omitted any `NNNp` value is accepted. */
  allowedResolutions?: string[]
}

export const DEFAULT_MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  { value: 'mock-video-standard', label: 'Mock Video Standard', cost: 6 },
  { value: 'mock-video-pro', label: 'Mock Video Pro', cost: 12 },
]

export type DefaultModelSelector = ModelSelectionPort

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Deterministic, dependency-free model selection strategy.
 *
 * - Honours `input.selectedModel` when it matches a catalog entry, otherwise falls back to
 *   `defaultModel` (or the first catalog entry).
 * - The final shot is upgraded to the most expensive catalog model ("hero" strategy) when a
 *   stronger option exists; opening and middle shots keep the selected model.
 * - Cost per shot = `model.cost * duration / 5`, rounded to 2 decimals.
 */
export function createDefaultModelSelector(options: DefaultModelSelectorOptions = {}): DefaultModelSelector {
  const catalog = (options.catalog?.length ? options.catalog : [...DEFAULT_MODEL_CATALOG])
    .map((entry) => ({ ...entry }))
  const fallbackModel = options.defaultModel?.trim() || catalog[0]!.value
  const balance = options.balance ?? 1000

  return {
    async planStoryboardVideo(input: ShortDramaStoryboardModelSelectionInput): Promise<StoryboardVideoPlanResult> {
      const requested = input.selectedModel?.trim()
      const selected = catalog.find((entry) => entry.value === requested)
        ?? catalog.find((entry) => entry.value === fallbackModel)
        ?? catalog[0]!
      const hero = [...catalog]
        .filter((entry) => entry.cost > selected.cost)
        .sort((a, b) => b.cost - a.cost)[0]

      const duration = Number.isFinite(input.duration) && input.duration > 0 ? input.duration : 5
      const shots = input.shots.length > 0 ? input.shots : [{ stage: 'shot-1', prompt: '' }]
      const shotModelPlan: StoryboardShotModelPlan[] = shots.map((shot, index) => {
        const isLast = index === shots.length - 1
        const strategy: StoryboardShotModelPlan['strategy'] = isLast
          ? 'hero'
          : index === 0
            ? 'default'
            : 'transition'
        const option = isLast && hero ? hero : selected
        const estimatedCost = round2(option.cost * (duration / 5))
        const reason = isLast && hero
          ? 'Final shot uses the stronger model to land the ending beat.'
          : strategy === 'transition'
            ? 'Transition shot stays on the selected model to keep cost predictable.'
            : 'Opening shot stays on the selected model for a stable first frame.'
        return {
          stage: shot.stage,
          selectedModel: { ...option },
          estimatedCost,
          reason,
          strategy,
        }
      })

      const estimatedCost = round2(shotModelPlan.reduce((sum, shot) => sum + shot.estimatedCost, 0))
      const perShotEstimatedCost = round2(estimatedCost / shotModelPlan.length)

      return {
        taskType: input.forceTaskType,
        selectedModel: { ...selected },
        estimatedCost,
        perShotEstimatedCost,
        reason: `${shotModelPlan.length} shot(s) x ${duration}s; ${
          hero ? `final shot upgraded to ${hero.label}` : `all shots on ${selected.label}`
        }.`,
        alternatives: catalog
          .filter((entry) => entry.value !== selected.value)
          .map((entry) => ({ ...entry })),
        balance,
        hasEnoughBalance: balance >= estimatedCost,
        shotModelPlan,
      }
    },

    validateReferenceFixedModel(input) {
      const modelId = input.modelId.trim()
      if (!modelId) {
        throw new ShotgraphError('INVALID_MODEL', 'A video model id is required for reference-fixed edits.')
      }
      const resolution = input.preferredVideoResolution?.trim()
      if (!resolution) {
        return
      }
      const allowed = options.allowedResolutions
      const valid = allowed
        ? allowed.includes(resolution)
        : /^\d{3,4}p$/i.test(resolution)
      if (!valid) {
        throw new ShotgraphError(
          'INVALID_RESOLUTION',
          `Unsupported video resolution "${resolution}".`,
        )
      }
    },
  }
}

/** Shared stateless default instance. */
export const defaultModelSelector: ModelSelectionPort = createDefaultModelSelector()

// ---------------------------------------------------------------------------
// MockMediaPort
// ---------------------------------------------------------------------------

export interface MockMediaPortOptions {
  durationMs?: number
  width?: number
  height?: number
  aspectRatio?: string
  portraitExtractionConcurrency?: number
}

const MOCK_FRAME_PALETTE = ['#1f2937', '#312e81', '#164e63', '#3f6212', '#7c2d12', '#4a1d96'] as const

function fnv1a(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a))
  let y = Math.abs(Math.round(b))
  while (y !== 0) {
    const next = x % y
    x = y
    y = next
  }
  return x || 1
}

function escapeXmlText(value: string): string {
  return value.replace(/[^A-Za-z0-9 _./:-]/g, '')
}

function buildPlaceholderFrame(seed: string, label: string, index: number, total: number): string {
  const fill = MOCK_FRAME_PALETTE[(index + seed.charCodeAt(0)) % MOCK_FRAME_PALETTE.length]
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90" viewBox="0 0 160 90">',
    `<rect width="160" height="90" rx="8" fill="${fill}"/>`,
    '<circle cx="80" cy="34" r="14" fill="#f8fafc" fill-opacity="0.85"/>',
    '<path d="M52 82c4-16 14-24 28-24s24 8 28 24" fill="#f8fafc" fill-opacity="0.85"/>',
    `<text x="80" y="15" text-anchor="middle" font-family="monospace" font-size="9" fill="#e2e8f0">${escapeXmlText(label)} ${index + 1}/${total}</text>`,
    '</svg>',
  ].join('')
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/**
 * Deterministic offline media port.
 *
 * - `probeSourceVideo` reads optional hints from `mock://` URLs:
 *   `mock://video/demo?durationMs=14000&aspectRatio=16:9&width=1920&height=1080`.
 *   Without hints it returns the configured defaults (24s, 1080x1920, 9:16).
 * - `clipSegments` returns deterministic `mock://clips/...` URLs.
 * - Frame extraction returns lightweight inline SVG data URLs — no filesystem, no ffmpeg, no network.
 */
export class MockMediaPort implements MediaPort {
  /** Forwarded verbatim so the video-inspired planner can bound portrait concurrency. */
  readonly portraitExtractionConcurrency?: number
  private readonly defaults: Required<Omit<MockMediaPortOptions, 'portraitExtractionConcurrency'>>

  constructor(options: MockMediaPortOptions = {}) {
    this.portraitExtractionConcurrency = options.portraitExtractionConcurrency
    this.defaults = {
      durationMs: options.durationMs ?? 24_000,
      width: options.width ?? 1080,
      height: options.height ?? 1920,
      aspectRatio: options.aspectRatio ?? '9:16',
    }
  }

  async probeSourceVideo(url: string): Promise<VideoProbeResult> {
    const normalized = url.trim()
    if (!normalized) {
      throw new ShotgraphError('INVALID_MEDIA_URL', 'probeSourceVideo requires a non-empty URL.')
    }
    const hints = this.parseHints(normalized)
    return {
      durationMs: hints.durationMs,
      width: hints.width,
      height: hints.height,
      aspectRatio: hints.aspectRatio,
    }
  }

  async clipSegments(url: string, segments: MediaSegmentInput[]): Promise<MediaSegmentOutput[]> {
    const normalized = url.trim()
    if (!normalized) {
      throw new ShotgraphError('INVALID_MEDIA_URL', 'clipSegments requires a non-empty URL.')
    }
    const slug = fnv1a(normalized)
    return segments.map((segment) => {
      const startMs = Math.max(0, Math.round(segment.startMs))
      const endMs = Math.max(startMs, Math.round(segment.endMs))
      return {
        sourceVideoUrl: segment.sourceVideoUrl?.trim() || normalized,
        startMs: segment.startMs,
        endMs: segment.endMs,
        clipUrl: `mock://clips/${slug}/${startMs}-${endMs}.mp4`,
        reason: segment.reason,
        durationSeconds: Math.max(1, Math.round((endMs - startMs) / 1000)),
      }
    })
  }

  async extractDenseFrames(url: string, frameCount: number): Promise<string[]> {
    const count = Math.max(0, Math.floor(frameCount))
    const slug = fnv1a(url.trim() || 'mock-video')
    return Array.from({ length: count }, (_, index) => (
      buildPlaceholderFrame(slug, 'MOCK FRAME', index, count)
    ))
  }

  async extractFrameAtTimestamps(url: string, timestampsMs: number[]): Promise<string[]> {
    const slug = fnv1a(url.trim() || 'mock-video')
    return timestampsMs.map((timestamp, index) => (
      buildPlaceholderFrame(slug, `MOCK ${Math.round(timestamp)}ms`, index, timestampsMs.length)
    ))
  }

  private parseHints(url: string): {
    durationMs: number
    width: number
    height: number
    aspectRatio: string
  } {
    let durationMs = this.defaults.durationMs
    let width = this.defaults.width
    let height = this.defaults.height
    let aspectRatio = this.defaults.aspectRatio

    if (url.startsWith('mock://')) {
      try {
        const parsed = new URL(url)
        const durationHint = Number(parsed.searchParams.get('durationMs'))
        if (Number.isFinite(durationHint) && durationHint > 0) {
          durationMs = Math.round(durationHint)
        }
        const widthHint = Number(parsed.searchParams.get('width'))
        const heightHint = Number(parsed.searchParams.get('height'))
        if (Number.isFinite(widthHint) && widthHint > 0) width = Math.round(widthHint)
        if (Number.isFinite(heightHint) && heightHint > 0) height = Math.round(heightHint)
        const ratioHint = parsed.searchParams.get('aspectRatio')?.trim()
        if (ratioHint && /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(ratioHint)) {
          aspectRatio = ratioHint
        } else if (parsed.searchParams.has('width') && parsed.searchParams.has('height')) {
          const divisor = gcd(width, height)
          aspectRatio = `${Math.round(width / divisor)}:${Math.round(height / divisor)}`
        }
      } catch {
        // Malformed mock URL: fall back to the configured defaults.
      }
    }

    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new ShotgraphError('INVALID_MEDIA_URL', 'Mock source duration must be a positive number of milliseconds.')
    }

    return { durationMs, width, height, aspectRatio }
  }
}

// ---------------------------------------------------------------------------
// InMemoryWorkflowStore + JsonFileExporter
// ---------------------------------------------------------------------------

export interface InMemoryWorkflowStoreOptions {
  /** Prefix for generated ids. Defaults to `wf`, producing `wf-0001`, `wf-0002`, ... */
  idPrefix?: string
  /** Injectable clock for deterministic tests. */
  clock?: () => Date
  /** `status` reported by `start()`. Defaults to `running`. */
  startedStatus?: string
  /** `runStatus` reported by `start()`. Defaults to `queued`. */
  startedRunStatus?: string
}

/**
 * Zero-dependency in-memory workflow store implementing the full {@link WorkflowStorePort}.
 * Ideal for tests, demos and local prototypes.
 */
export class InMemoryWorkflowStore implements WorkflowStorePort {
  private readonly workflows = new Map<string, StoredWorkflow>()
  private readonly idPrefix: string
  private readonly clock: () => Date
  private readonly startedStatus: string
  private readonly startedRunStatus: string
  private sequence = 0

  constructor(options: InMemoryWorkflowStoreOptions = {}) {
    this.idPrefix = options.idPrefix?.trim() || 'wf'
    this.clock = options.clock ?? (() => new Date())
    this.startedStatus = options.startedStatus ?? 'running'
    this.startedRunStatus = options.startedRunStatus ?? 'queued'
  }

  async create(userId: string, payload: WorkflowCreatePayload): Promise<WorkflowCreateResult> {
    const owner = userId.trim()
    if (!owner) {
      throw new ShotgraphError('INVALID_WORKFLOW_OWNER', 'create() requires a non-empty userId.')
    }
    if (!payload || typeof payload.title !== 'string' || !payload.title.trim()) {
      throw new ShotgraphError('INVALID_WORKFLOW_PAYLOAD', 'create() requires a workflow payload with a title.')
    }
    if (!Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) {
      throw new ShotgraphError('INVALID_WORKFLOW_PAYLOAD', 'create() requires nodes and edges arrays.')
    }

    this.sequence += 1
    const id = `${this.idPrefix}-${String(this.sequence).padStart(4, '0')}`
    const now = this.clock().toISOString()
    const record: StoredWorkflow = {
      id,
      userId: owner,
      title: payload.title,
      description: payload.description,
      status: 'draft',
      payload: structuredClone(payload),
      createdAt: now,
      updatedAt: now,
    }
    this.workflows.set(id, record)
    return { id, title: record.title }
  }

  async start(workflowId: string, userId: string): Promise<StartedWorkflowSummary> {
    const workflow = this.requireOwned(workflowId, userId)
    if (workflow.status === 'running') {
      throw new ShotgraphError('WORKFLOW_ALREADY_RUNNING', `Workflow ${workflowId} is already running.`)
    }
    const now = this.clock().toISOString()
    workflow.status = 'running'
    workflow.startedAt = now
    workflow.updatedAt = now
    const summary: StartedWorkflowSummary = {
      id: workflow.id,
      title: workflow.title,
      status: this.startedStatus,
      runStatus: this.startedRunStatus,
    }
    workflow.summary = { ...summary }
    return { ...summary }
  }

  async delete(workflowId: string, userId: string): Promise<void> {
    this.requireOwned(workflowId, userId)
    this.workflows.delete(workflowId)
  }

  async get(workflowId: string): Promise<StoredWorkflow | undefined> {
    const workflow = this.workflows.get(workflowId)
    return workflow ? structuredClone(workflow) : undefined
  }

  async list(filter: WorkflowListFilter = {}): Promise<StoredWorkflow[]> {
    return [...this.workflows.values()]
      .filter((workflow) => !filter.userId || workflow.userId === filter.userId)
      .filter((workflow) => !filter.status || workflow.status === filter.status)
      .map((workflow) => structuredClone(workflow))
  }

  private requireOwned(workflowId: string, userId: string): StoredWorkflow {
    const workflow = this.workflows.get(workflowId)
    if (!workflow) {
      throw new ShotgraphError('WORKFLOW_NOT_FOUND', `Workflow ${workflowId} does not exist.`)
    }
    if (workflow.userId !== userId.trim()) {
      throw new ShotgraphError('WORKFLOW_FORBIDDEN', `Workflow ${workflowId} is not owned by the caller.`)
    }
    return workflow
  }
}

export interface JsonFileExporterOptions {
  /** Directory that receives the JSON files. Created on demand. */
  outputDir: string
  /** JSON indentation. Defaults to 2. */
  space?: number
}

/**
 * Writes workflow graphs and arbitrary JSON artifacts to disk.
 * File names are reduced to a safe basename; path traversal is rejected by construction.
 */
export class JsonFileExporter {
  readonly outputDir: string
  private readonly space: number

  constructor(options: JsonFileExporterOptions) {
    if (!options.outputDir?.trim()) {
      throw new ShotgraphError('INVALID_EXPORT_DIR', 'JsonFileExporter requires an outputDir.')
    }
    this.outputDir = options.outputDir
    this.space = options.space ?? 2
  }

  async exportJson(fileName: string, data: unknown): Promise<string> {
    const safeName = normalizeJsonFileName(fileName)
    await mkdir(this.outputDir, { recursive: true })
    const target = path.join(this.outputDir, safeName)
    await writeFile(target, `${JSON.stringify(data, null, this.space)}\n`, 'utf8')
    return target
  }

  async exportWorkflow(workflow: StoredWorkflow, fileName?: string): Promise<string> {
    return this.exportJson(fileName ?? `${workflow.id}.workflow.json`, workflow)
  }

  async exportWorkflows(workflows: StoredWorkflow[]): Promise<string[]> {
    const written: string[] = []
    for (const workflow of workflows) {
      written.push(await this.exportWorkflow(workflow))
    }
    return written
  }
}

export function createJsonFileExporter(outputDir: string, options: Omit<JsonFileExporterOptions, 'outputDir'> = {}): JsonFileExporter {
  return new JsonFileExporter({ outputDir, ...options })
}

function normalizeJsonFileName(fileName: string): string {
  const base = fileName.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '')
  if (!cleaned) {
    throw new ShotgraphError('INVALID_EXPORT_FILE_NAME', 'Export file name must contain at least one safe character.')
  }
  return cleaned.toLowerCase().endsWith('.json') ? cleaned : `${cleaned}.json`
}

// ---------------------------------------------------------------------------
// MockLlmPort
// ---------------------------------------------------------------------------

export interface MockLlmPortOptions {
  /**
   * Optional hook invoked for every call before the built-in deterministic router.
   * Return a string to override the response, or `undefined` to fall back to the router.
   * Throwing simulates an LLM failure.
   */
  respond?: (messages: LlmMessage[], callIndex: number) => Promise<string | undefined> | string | undefined
}

interface MockPromptContext {
  system: string
  user: string
  hasVideo: boolean
  imageCount: number
}

function collectPromptContext(messages: LlmMessage[]): MockPromptContext {
  let system = ''
  let user = ''
  let hasVideo = false
  let imageCount = 0

  for (const message of messages) {
    if (typeof message.content === 'string') {
      if (message.role === 'system') system += `\n${message.content}`
      else user += `\n${message.content}`
      continue
    }
    for (const part of message.content) {
      if (part.type === 'text') {
        if (message.role === 'system') system += `\n${part.text}`
        else user += `\n${part.text}`
      } else if (part.type === 'image_url') {
        imageCount += 1
      } else if (part.type === 'video_url') {
        hasVideo = true
      }
    }
  }

  return { system: system.trim(), user: user.trim(), hasVideo, imageCount }
}

function isChineseTemplate(system: string): boolean {
  // Every English prompt template opens with "You are <brand>'s ..."; Chinese templates never do.
  return !/(^|\n)You are\s/.test(system)
}

const MOCK_ZH_CHARACTERS = ['林小满', '陈学长', '老板娘'] as const
const MOCK_EN_CHARACTERS = ['Lin Xiaoman', 'Chen', 'Landlady'] as const

function pickCharacters(zh: boolean): string[] {
  return [...(zh ? MOCK_ZH_CHARACTERS : MOCK_EN_CHARACTERS)]
}

function scaledIndex(index: number, count: number, poolLength: number): number {
  if (count <= 1) return 0
  return Math.min(poolLength - 1, Math.round((index * (poolLength - 1)) / (count - 1)))
}

function buildMockStoryboardPlan(text: string, zh: boolean): Record<string, unknown> {
  const countMatch = text.match(/必须拆成\s*(\d+)\s*段/) ?? text.match(/exactly\s+(\d+)\s+consecutive\s+shots/i) ?? text.match(/into\s+(\d+)\s+(?:consecutive\s+)?shots/i)
  const parsedCount = countMatch ? Number(countMatch[1]) : 4
  const shotCount = Math.min(12, Math.max(1, Number.isFinite(parsedCount) ? parsedCount : 4))
  const showcase = /主体展示|character showcase/i.test(text)

  const characters = showcase
    ? [zh ? '黑衣女特工' : 'Agent in Black']
    : pickCharacters(zh)

  const dramaStagesZh = ['开场建立', '关系铺垫', '冲突推进', '情绪抬升', '转折爆发', '结尾落点']
  const dramaStagesEn = ['Opening', 'Setup', 'Conflict', 'Escalation', 'Climax', 'Ending']
  const showcaseStagesZh = shotCount >= 6
    ? ['亮相镜头', '行进展示', '转身细节', '标志动作', '气场推进', '定格收尾']
    : ['亮相镜头', '行进展示', '标志动作', '定格收尾']
  const showcaseStagesEn = shotCount >= 6
    ? ['Debut', 'Walk', 'Turn Detail', 'Signature Move', 'Presence', 'Final Pose']
    : ['Debut', 'Walk', 'Signature Move', 'Final Pose']

  const stagePool = showcase
    ? (zh ? showcaseStagesZh : showcaseStagesEn)
    : (zh ? dramaStagesZh : dramaStagesEn)
  const emotionsZh = ['平静', '好奇', '紧张', '压抑', '张力拉满', '余韵收住']
  const emotionsEn = ['calm', 'curious', 'tense', 'restrained', 'high tension', 'lingering']
  const emotionPool = zh ? emotionsZh : emotionsEn

  const scene = showcase
    ? (zh ? '城市天台' : 'a city rooftop')
    : (zh ? '大学宿舍' : 'a college dorm')
  const stages = Array.from({ length: shotCount }, (_, index) => stagePool[scaledIndex(index, shotCount, stagePool.length)]!)
  const emotions = Array.from({ length: shotCount }, (_, index) => emotionPool[scaledIndex(index, shotCount, emotionPool.length)]!)

  const shotPlan = Array.from({ length: shotCount }, (_, index) => {
    const stage = stages[index]!
    const names = showcase ? [characters[0]!] : pickShotCharacterNames(characters, index)
    const emotion = emotions[index]!
    const summary = zh
      ? `${stage}：${names.join('与')}在${scene}推进这一段的关键动作。`
      : `${stage}: ${names.join(' and ')} drive the key action of this beat in ${scene}.`
    const renderPrompt = zh
      ? `${stage}镜头，${names.join('与')}在${scene}，${emotion}的情绪，电影感画面，中景平稳推进，不要字幕和水印。`
      : `${stage} shot, ${names.join(' and ')} in ${scene}, ${emotion} mood, cinematic framing, steady medium shot, no subtitles or watermarks.`
    return { stage, summary, emotion, characterNames: names, renderPrompt }
  })

  return {
    title: showcase ? (zh ? `${characters[0]}人物展示短片` : `${characters[0]} showcase`) : (zh ? '宿舍夜谈' : 'Dorm Night Talk'),
    summary: showcase
      ? (zh ? `用 ${shotCount} 个镜头展示${characters[0]}的亮相、动作与收尾气场。` : `A ${shotCount}-shot showcase of ${characters[0]}.`)
      : (zh ? '几个角色在同一个夜晚场景里完成一次完整的情感推进。' : 'A small cast moves through one complete emotional arc in a single night scene.'),
    characters,
    scene,
    beats: stages,
    tone: showcase ? (zh ? '冷峻利落' : 'sharp and stylised') : (zh ? '日常治愈' : 'grounded and warm'),
    finalPrompt: zh ? '统一电影感风格，角色前后一致，不要字幕和水印。' : 'Consistent cinematic look, stable characters, no subtitles or watermarks.',
    shotPlan,
  }
}

function pickShotCharacterNames(characters: string[], index: number): string[] {
  const length = characters.length
  if (length === 0) return []
  if (length === 1) return [characters[0]!]
  if (index % 2 === 0) {
    return [characters[index % length]!]
  }
  const first = index % length
  const second = (index + 1) % length
  return [characters[Math.min(first, second)]!, characters[Math.max(first, second)]!]
}

function buildMockPlotParse(userText: string, zh: boolean): Record<string, unknown> {
  const windowMatch = userText.match(/窗口\s*(\d+)ms\s*到\s*(\d+)ms/) ?? userText.match(/from\s+(\d+)ms\s+to\s+(\d+)ms/i)
  const windowStart = windowMatch ? Number(windowMatch[1]) : 0
  const windowEnd = windowMatch ? Number(windowMatch[2]) : 12_000
  const durationMs = windowEnd - windowStart
  const maxSegments = Math.floor(durationMs / 1000)
  if (maxSegments < 3) {
    throw new Error(`MockLlmPort: plot window ${durationMs}ms is too short to split into 3 segments of at least 1s each.`)
  }
  const segmentCount = Math.min(6, Math.max(3, Math.floor(durationMs / 3000)))
  const base = Math.floor(durationMs / segmentCount)

  const characterA = zh ? '林小满' : 'Lin Xiaoman'
  const characterB = zh ? '陈学长' : 'Chen'
  const characters = [
    {
      id: 'character-1',
      name: characterA,
      summary: zh ? '短片女主角' : 'The lead of the reference clip',
      appearance: zh ? '黑色长发，眼神坚定' : 'Long black hair, determined gaze',
      outfit: zh ? '米色风衣' : 'Beige trench coat',
      hairstyle: zh ? '高马尾' : 'High ponytail',
      relation: zh ? `${characterB}的旧识` : `Old friend of ${characterB}`,
    },
    {
      id: 'character-2',
      name: characterB,
      summary: zh ? '沉稳的学长' : 'The calm senior',
      appearance: zh ? '短发，轮廓清晰' : 'Short hair, sharp features',
      outfit: zh ? '深蓝外套' : 'Navy jacket',
      hairstyle: zh ? '利落短发' : 'Neat short hair',
      relation: zh ? `${characterA}的旧识` : `Old friend of ${characterA}`,
    },
  ]

  const segmentStagesZh = ['亮相', '推进', '交锋', '转折', '升温', '收尾']
  const segmentStagesEn = ['Debut', 'Advance', 'Confrontation', 'Turn', 'Escalation', 'Landing']
  const stagePool = zh ? segmentStagesZh : segmentStagesEn
  const emotionsZh = ['平静', '试探', '紧张', '压抑', '张力拉满', '余韵收住']
  const emotionsEn = ['calm', 'probing', 'tense', 'restrained', 'high tension', 'lingering']
  const emotionPool = zh ? emotionsZh : emotionsEn
  const camerasZh = ['缓慢推近', '侧向跟拍', '手持跟随', '停顿特写', '快速推进', '缓慢拉远']
  const camerasEn = ['slow push-in', 'lateral tracking', 'handheld follow', 'held close-up', 'fast push-in', 'slow pull-back']
  const cameraPool = zh ? camerasZh : camerasEn

  const replaceMatch = userText.match(/替换目标：(.+)/) ?? userText.match(/Replacement goal:\s*(.+)/)
  const replaceIntent = replaceMatch?.[1]?.trim() || (zh ? '将原片主体替换为新的角色与场景设定' : 'Replace the source subjects with the new cast and setting')

  let cursor = windowStart
  const segments = Array.from({ length: segmentCount }, (_, index) => {
    const startMs = cursor
    const endMs = index === segmentCount - 1 ? windowEnd : startMs + base
    cursor = endMs
    const slot = scaledIndex(index, segmentCount, stagePool.length)
    const stage = stagePool[slot]!
    const emotion = emotionPool[slot]!
    const camera = cameraPool[slot]!
    const characterIds = index % 3 === 0
      ? ['character-1']
      : index % 3 === 1
        ? ['character-1', 'character-2']
        : ['character-2']
    const who = characterIds.length > 1
      ? (zh ? `${characterA}与${characterB}` : `${characterA} and ${characterB}`)
      : (characterIds[0] === 'character-1' ? characterA : characterB)
    return {
      index,
      startMs,
      endMs,
      summary: zh ? `${stage}：${who}在夜里的校园完成这一段的关键互动。` : `${stage}: ${who} play out the key beat of this segment on the night campus.`,
      action: zh ? `${who}停下脚步、对视并完成一个明确动作。` : `${who} stop, exchange a look and complete one clear action.`,
      emotion,
      camera,
      endingBeat: zh ? '动作停住半拍再切下一段' : 'hold the action for half a beat before the cut',
      characterIds,
      editableSubject: who,
      editableScene: zh ? '夜晚的校园主干道' : 'the main campus walkway at night',
      editableAction: zh ? '对视后转身继续前行' : 'turn and keep walking after the look',
      keepElements: zh ? ['镜头运动', '停顿节奏'] : ['camera movement', 'pause rhythm'],
      editGoal: zh ? '保留镜头结构，替换主体与动作细节' : 'keep the camera structure, restage subject and action',
      renderPrompt: zh
        ? `保留原片第 ${index + 1} 段的${camera}与停顿节奏，主体替换为${who}，${emotion}的情绪，夜景电影感，不要字幕和水印。`
        : `Keep the ${camera} and pause rhythm of source segment ${index + 1}; restage the subjects as ${who} with a ${emotion} mood, cinematic night look, no subtitles or watermarks.`,
      editInstruction: zh
        ? `保留第 ${index + 1} 段原片镜头运动与停顿，把主体替换为${who}的表演。`
        : `Keep the camera movement and pauses of segment ${index + 1}; restage the performance as ${who}.`,
      sourceSummary: zh
        ? `原片第 ${index + 1} 段：镜头${camera}并停留在主体动作上。`
        : `Source segment ${index + 1}: the camera ${camera} and rests on the subject's action.`,
    }
  })

  return {
    totalDurationMs: durationMs,
    overallSummary: zh ? '一段发生在夜晚校园的短剧片段，两个角色从重逢走向正面对峙。' : 'A short night-campus scene where two old friends move from reunion to confrontation.',
    characters,
    segments,
    relationshipSummary: zh ? `${characterA}与${characterB}是旧识，重逢后关系逐渐紧张。` : `${characterA} and ${characterB} are old friends whose reunion turns tense.`,
    rhythmSummary: zh ? '前段舒缓建立，中段逐步加速，结尾停在停顿上。' : 'Slow establishment, accelerating middle, ending on a held pause.',
    endingBeat: zh ? '结尾用一次定格停顿收住情绪。' : 'The ending lands on a held freeze-frame pause.',
    keepRules: zh
      ? ['保持同一人物身份与脸部特征不变', '保持原片镜头节奏和停顿感']
      : ['Keep each character identity and facial features unchanged', 'Keep the source camera rhythm and pauses'],
    replaceIntent,
  }
}

function buildMockCharacterExtraction(zh: boolean): Record<string, unknown> {
  return {
    characters: [
      {
        id: 'character-1',
        name: zh ? '林小满' : 'Lin Xiaoman',
        appearance: zh ? '黑色长发，眼神坚定，身形清瘦' : 'Long black hair, determined eyes, slender build',
        outfit: zh ? '米色长风衣，深色长裤' : 'Long beige trench coat, dark trousers',
        hairstyle: zh ? '高马尾' : 'High ponytail',
        personality: zh ? '沉稳、倔强' : 'composed, stubborn',
        relation: zh ? '与陈学长是旧识' : 'Old friend of Chen',
        bestFrameIndices: [1, 4, 9],
      },
      {
        id: 'character-2',
        name: zh ? '陈学长' : 'Chen',
        appearance: zh ? '短发，轮廓清晰，身形挺拔' : 'Short hair, sharp features, upright posture',
        outfit: zh ? '深蓝外套，白色内搭' : 'Navy jacket over a white shirt',
        hairstyle: zh ? '利落短发' : 'Neat short hair',
        personality: zh ? '冷静、克制' : 'calm, restrained',
        relation: zh ? '与林小满是旧识' : 'Old friend of Lin Xiaoman',
        bestFrameIndices: [2, 7],
      },
    ],
    worldContext: zh ? '夜晚的校园，暖色路灯与冷色月光形成对比，整体是写实电影质感。' : 'A campus at night with warm street lamps against cool moonlight, realistic cinematic look.',
  }
}

function buildMockNewStory(userText: string, zh: boolean): Record<string, unknown> {
  const characters: Array<{ id: string; name: string }> = []
  const linePattern = /^\s*-\s*(character-\d+):\s*(.+?)\s*$/gm
  for (const match of userText.matchAll(linePattern)) {
    characters.push({ id: match[1]!, name: match[2]!.trim() })
  }
  if (characters.length === 0) {
    characters.push({ id: 'character-1', name: zh ? '林小满' : 'Lin Xiaoman' })
  }

  const stages = zh ? ['重逢开场', '并肩推进', '冲突升级', '记忆点收尾'] : ['Reunion', 'Side by Side', 'Rising Conflict', 'Final Beat']
  const durations = [5, 5, 6, 4]
  const emotions = zh ? ['平静', '温暖', '紧张', '释然'] : ['calm', 'warm', 'tense', 'relieved']

  const shotPlan = stages.map((stage, index) => {
    const ids = characters.map((character) => character.id)
    const names = characters.map((character) => character.name)
    return {
      stage,
      summary: zh ? `${stage}：${names.join('与')}在夜色里推进新的故事。` : `${stage}: ${names.join(' and ')} push the new story forward at night.`,
      emotion: emotions[index]!,
      durationSeconds: durations[index]!,
      renderPrompt: zh
        ? `${stage}镜头，${names.join('与')}，夜晚天台与校园灯光，电影感画面，角色外貌与服装保持一致，不要字幕和水印。`
        : `${stage} shot featuring ${names.join(' and ')} on a rooftop above campus lights, cinematic, consistent character look and wardrobe, no subtitles or watermarks.`,
      characterIds: ids,
      ...(index === 2 ? { dialogue: zh ? '这一次，换我先开口。' : 'This time, I speak first.' } : {}),
    }
  })

  return {
    title: zh ? '夜行新章' : 'A New Night Chapter',
    summary: zh ? '沿用原片角色，在全新的夜晚场景里展开一段新的短剧故事。' : 'The extracted cast returns in a brand-new night-time short story.',
    scene: zh ? '夜晚的校园天台与灯光走廊' : 'A campus rooftop and lit corridors at night',
    tone: zh ? '电影感、克制而温暖' : 'cinematic, restrained and warm',
    shotPlan,
  }
}

function buildMockSegmentPrompts(userText: string, zh: boolean): Record<string, unknown> {
  const countMatch = userText.match(/固定段数：(\d+)/) ?? userText.match(/Segment count:\s*(\d+)/i)
  const count = Math.min(12, Math.max(1, countMatch ? Number(countMatch[1]) : 3))
  const storyMatch = userText.match(/改写要求：(.+)/) ?? userText.match(/Rewrite request:\s*(.+)/i)
  const story = storyMatch?.[1]?.trim() || (zh ? '保持改编主体与内容一致' : 'keep the adapted subject and content consistent')
  const prompts = Array.from({ length: count }, (_, index) => (
    zh
      ? `保留原片对应时间段的镜头运动、节奏和停顿感，把主体和内容改写为：${story}（第 ${index + 1} 段）。`
      : `Keep the camera movement, rhythm and pauses of the matching source segment; rewrite the subject and content as: ${story} (segment ${index + 1}).`
  ))
  return { prompts }
}

function buildMockResponse(messages: LlmMessage[], channel: 'plan' | 'plot'): string {
  const context = collectPromptContext(messages)
  const zh = isChineseTemplate(context.system)

  if (channel === 'plot' || context.hasVideo) {
    return JSON.stringify(buildMockPlotParse(context.user, zh))
  }
  if (/角色分离|character extraction/i.test(context.system)) {
    return JSON.stringify(buildMockCharacterExtraction(zh))
  }
  if (/参考成片改编提示词|reference-fixed/i.test(context.system)) {
    return JSON.stringify(buildMockSegmentPrompts(context.user, zh))
  }
  if (/短剧创作助手|new story/i.test(context.system)) {
    return JSON.stringify(buildMockNewStory(context.user, zh))
  }
  return JSON.stringify(buildMockStoryboardPlan(`${context.system}\n${context.user}`, zh))
}

/**
 * Deterministic offline LLM port.
 *
 * Routes each call by inspecting the system prompt / content parts and returns schema-valid JSON
 * for every planning step: storyboard plan, plot parse, character extraction, new-story plan and
 * reference-fixed segment prompts. Every call is recorded in {@link MockLlmPort.calls}.
 */
export class MockLlmPort implements LlmPort {
  readonly calls: LlmMessage[][] = []
  private readonly respond?: MockLlmPortOptions['respond']

  constructor(options: MockLlmPortOptions = {}) {
    this.respond = options.respond
  }

  async invokeStoryboardPlan(messages: LlmMessage[]): Promise<string> {
    return this.handle(messages, 'plan')
  }

  async invokePlotParse(messages: LlmMessage[]): Promise<string> {
    return this.handle(messages, 'plot')
  }

  private async handle(messages: LlmMessage[], channel: 'plan' | 'plot'): Promise<string> {
    const callIndex = this.calls.length
    this.calls.push(messages)
    if (this.respond) {
      const override = await this.respond(messages, callIndex)
      if (override !== undefined) {
        return override
      }
    }
    return buildMockResponse(messages, channel)
  }
}

/** Convenience factory: a complete offline port set for demos, tests and prototypes. */
export function createMockPorts(options: {
  media?: MockMediaPortOptions
  store?: InMemoryWorkflowStoreOptions
  selector?: DefaultModelSelectorOptions
  llm?: MockLlmPortOptions
} = {}): ShotgraphPorts & { llm: MockLlmPort; media: MockMediaPort; workflow: InMemoryWorkflowStore } {
  return {
    llm: new MockLlmPort(options.llm),
    modelSelection: createDefaultModelSelector(options.selector),
    media: new MockMediaPort(options.media),
    workflow: new InMemoryWorkflowStore(options.store),
  }
}
