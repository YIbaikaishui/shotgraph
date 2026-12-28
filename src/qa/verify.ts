import { ShotgraphError } from '../shared/errors'
import { STORYBOARD_ASPECT_RATIOS } from '../shared/storyboard-helpers'
import type { WorkflowCharacter } from '../shared/base-types'
import type { StoryboardShot, WorkflowNode } from '../shared/workflow-types'
import type {
  QaIssue,
  QaNodeRuntime,
  QaOptions,
  QaReport,
  QaRuleId,
  QaRuleResult,
  QaSeverity,
  QaWorkflowSnapshot,
} from './types'

export const QA_RULES: ReadonlyArray<{ ruleId: QaRuleId; title: string }> = [
  { ruleId: 'video-outputs', title: 'Every video node has a valid, accessible output' },
  { ruleId: 'execution-status', title: 'All tasks and executable nodes succeeded' },
  { ruleId: 'shot-parameters', title: 'Aspect ratio, shot duration and prompt quality are within bounds' },
  { ruleId: 'character-references', title: 'Character bindings and @图片N references stay consistent' },
  { ruleId: 'compose-graph', title: 'Compose node, its input order and its edges are complete' },
]

export const DEFAULT_QA_OPTIONS = {
  minPromptLength: 12,
  maxPromptLength: 4000,
  minShotDurationSeconds: 1,
  maxShotDurationSeconds: 15,
  allowedAspectRatios: [...STORYBOARD_ASPECT_RATIOS] as string[],
  maxCharacterReferences: 2,
  errorPenalty: 20,
  warningPenalty: 5,
} as const

const EXECUTABLE_NODE_TYPES = new Set(['image', 'video', 'audio', 'compose'])
const PROJECT_REFERENCE_LABEL = '项目参考'
const TOKEN_PREFIX = '@图片'
const TOKEN_DELIMITERS = new Set([
  ' ', '\t', '\n', '\r', ',', '，', '。', '.', '；', ';', '、', ':', '：', '!', '！', '?', '？',
  '(', '（', ')', '）', '[', '【', ']', '】', '@', '"', "'", '“', '”', '‘', '’', '《', '》', '/', '|',
])

interface ResolvedQaOptions {
  minPromptLength: number
  maxPromptLength: number
  minShotDurationSeconds: number
  maxShotDurationSeconds: number
  allowedAspectRatios: string[]
  maxCharacterReferences: number
  requireCompose?: boolean
  validateOutputUrl?: (url: string, node: WorkflowNode) => boolean
  errorPenalty: number
  warningPenalty: number
}

function resolveOptions(options?: QaOptions): ResolvedQaOptions {
  return {
    minPromptLength: options?.minPromptLength ?? DEFAULT_QA_OPTIONS.minPromptLength,
    maxPromptLength: options?.maxPromptLength ?? DEFAULT_QA_OPTIONS.maxPromptLength,
    minShotDurationSeconds: options?.minShotDurationSeconds ?? DEFAULT_QA_OPTIONS.minShotDurationSeconds,
    maxShotDurationSeconds: options?.maxShotDurationSeconds ?? DEFAULT_QA_OPTIONS.maxShotDurationSeconds,
    allowedAspectRatios: options?.allowedAspectRatios ?? [...DEFAULT_QA_OPTIONS.allowedAspectRatios],
    maxCharacterReferences: options?.maxCharacterReferences ?? DEFAULT_QA_OPTIONS.maxCharacterReferences,
    requireCompose: options?.requireCompose,
    validateOutputUrl: options?.validateOutputUrl,
    errorPenalty: options?.errorPenalty ?? DEFAULT_QA_OPTIONS.errorPenalty,
    warningPenalty: options?.warningPenalty ?? DEFAULT_QA_OPTIONS.warningPenalty,
  }
}

function isTemplatePlaceholder(value: string): boolean {
  return value.includes('{{') || value.includes('}}')
}

function defaultIsValidOutputUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed || isTemplatePlaceholder(trimmed)) {
    return false
  }
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || trimmed.startsWith('data:') || trimmed.startsWith('/')
}

/** First non-empty artifact URL found on a runtime entry. */
export function pickRuntimeOutputUrl(runtime: QaNodeRuntime | undefined): string | undefined {
  if (!runtime) {
    return undefined
  }
  const candidates = [
    runtime.outputUrl,
    runtime.outputs?.output_url,
    runtime.outputs?.video_url,
    runtime.outputs?.audio_url,
    runtime.outputs?.image_url,
    runtime.outputs?.url,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return undefined
}

function countBy<T>(items: T[], predicate: (item: T) => boolean): number {
  let total = 0
  for (const item of items) {
    if (predicate(item)) total += 1
  }
  return total
}

function readTokenLabel(
  text: string,
  start: number,
  knownLabels: string[],
): { label: string; known: boolean } {
  for (const label of knownLabels) {
    if (label && text.startsWith(label, start)) {
      return { label, known: true }
    }
  }
  if (text.startsWith(PROJECT_REFERENCE_LABEL, start)) {
    return { label: PROJECT_REFERENCE_LABEL, known: true }
  }
  let end = start
  while (end < text.length && !TOKEN_DELIMITERS.has(text[end]!)) {
    end += 1
  }
  return { label: text.slice(start, end), known: false }
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Collects the `{{nodeId.field}}` placeholders in an image reference value. The node id is the
 * text before the last `.` (the whole inner text when there is no dot), matching the materializer's
 * `{{charcard-1.output_url}}` / `{{image-shot-1.output_url}}` convention.
 */
function collectImagePlaceholders(value: unknown): string[] {
  if (typeof value !== 'string') {
    return []
  }
  const placeholders: string[] = []
  const matcher = /\{\{([^{}]+)\}\}/g
  let match: RegExpExecArray | null
  while ((match = matcher.exec(value)) !== null) {
    placeholders.push(match[0])
  }
  return placeholders
}

function placeholderNodeId(placeholder: string): string {
  const inner = placeholder.slice(2, -2).trim()
  const dot = inner.lastIndexOf('.')
  return dot > 0 ? inner.slice(0, dot) : inner
}

/**
 * Deterministically verifies a materialized storyboard workflow against the five hard QA gates.
 *
 * Pure function: no network, no filesystem, no clock. Pass `runtime` (and optionally `tasks`) inside
 * the workflow snapshot to enable execution checks; without it, rules 1 and 2 are reported as
 * skipped warnings while static graph checks (rules 3-5) still run.
 */
export function verifyStoryboardWorkflow(
  workflow: QaWorkflowSnapshot,
  options?: QaOptions,
): QaReport {
  if (!workflow || !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges)) {
    throw new ShotgraphError('INVALID_QA_TARGET', 'verifyStoryboardWorkflow requires a workflow snapshot with nodes and edges arrays.')
  }

  const resolved = resolveOptions(options)
  const { nodes, edges, shots, project } = workflow
  const charactersProvided = Array.isArray(workflow.characters)
  const characters: WorkflowCharacter[] = workflow.characters ?? []
  const runtime = workflow.runtime
  const runtimeProvided = runtime !== undefined

  const issues: QaIssue[] = []
  const skippedRules = new Set<QaRuleId>()

  const add = (
    ruleId: QaRuleId,
    severity: QaSeverity,
    code: string,
    message: string,
    suggestion: string,
    refs: { nodeId?: string; shotId?: string } = {},
  ): void => {
    const issue: QaIssue = { ruleId, severity, code, message, suggestion }
    if (refs.nodeId !== undefined) issue.nodeId = refs.nodeId
    if (refs.shotId !== undefined) issue.shotId = refs.shotId
    issues.push(issue)
  }

  const nodeById = new Map<string, WorkflowNode>()
  for (const node of nodes) {
    nodeById.set(node.id, node)
  }
  const videoNodes = nodes.filter((node) => node.type === 'video')
  const imageNodes = nodes.filter((node) => node.type === 'image')
  const audioNodes = nodes.filter((node) => node.type === 'audio')
  const composeNodes = nodes.filter((node) => node.type === 'compose')
  const videoNodeIds = new Set(videoNodes.map((node) => node.id))

  // -------------------------------------------------------------------------
  // Rule 1 — video-outputs
  // -------------------------------------------------------------------------
  if (videoNodes.length === 0) {
    add(
      'video-outputs',
      'error',
      'video-node-missing',
      'The workflow contains no video nodes.',
      'Materialize the storyboard shots into video nodes before running QA.',
    )
  }

  if (!runtimeProvided) {
    if (videoNodes.length > 0) {
      skippedRules.add('video-outputs')
      add(
        'video-outputs',
        'warning',
        'execution-evidence-missing',
        'No runtime evidence was supplied; video outputs were not verified.',
        'Attach `runtime` (per-node status and output URLs) to the QA snapshot after executing the workflow.',
      )
    }
  } else {
    for (const node of videoNodes) {
      const entry = runtime[node.id]
      if (!entry) {
        add(
          'video-outputs',
          'error',
          'video-output-missing',
          `Video node "${node.id}" has no runtime record and therefore no confirmed output.`,
          'Re-submit the shot generation task, then write its artifact URL into runtime[nodeId].outputUrl.',
          { nodeId: node.id },
        )
        continue
      }
      const rawOutput = pickRuntimeOutputUrl(entry)
      if (!rawOutput) {
        add(
          'video-outputs',
          'error',
          'video-output-missing',
          `Video node "${node.id}" has no accessible output URL.`,
          'Regenerate the video node and write the resulting URL into runtime[nodeId].outputUrl.',
          { nodeId: node.id },
        )
      } else {
        const valid = resolved.validateOutputUrl
          ? resolved.validateOutputUrl(rawOutput, node)
          : defaultIsValidOutputUrl(rawOutput)
        if (!valid) {
          add(
            'video-outputs',
            'error',
            'video-output-invalid',
            `Video node "${node.id}" has an invalid output URL: ${rawOutput.slice(0, 120)}.`,
            'Replace the output with a resolved, accessible artifact URL (no unresolved {{...}} placeholders).',
            { nodeId: node.id },
          )
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 2 — execution-status
  // -------------------------------------------------------------------------
  const executableNodes = nodes.filter((node) => EXECUTABLE_NODE_TYPES.has(node.type))
  if (!runtimeProvided) {
    if (executableNodes.length > 0 || (workflow.tasks?.length ?? 0) > 0) {
      skippedRules.add('execution-status')
      add(
        'execution-status',
        'warning',
        'execution-evidence-missing',
        'No runtime evidence was supplied; task and node execution statuses were not verified.',
        'Attach `runtime` and `tasks` to the QA snapshot after executing the workflow.',
      )
    }
  } else {
    for (const node of executableNodes) {
      const entry = runtime[node.id]
      if (!entry) {
        add(
          'execution-status',
          'error',
          'runtime-status-missing',
          `Executable node "${node.id}" (${node.type}) has no execution status and is treated as incomplete.`,
          'Execute the node and record runtime[nodeId].status = "succeeded".',
          { nodeId: node.id },
        )
        continue
      }
      if (entry.status !== 'succeeded') {
        const errorSuffix = entry.error ? ` Reported error: ${entry.error}` : ''
        add(
          'execution-status',
          'error',
          'runtime-status-failed',
          `Executable node "${node.id}" (${node.type}) has status "${entry.status ?? 'unknown'}", not "succeeded".${errorSuffix}`,
          'Regenerate the node; only nodes with status "succeeded" may enter compose.',
          { nodeId: node.id },
        )
      }
    }

    for (const runtimeNodeId of Object.keys(runtime)) {
      if (!nodeById.has(runtimeNodeId)) {
        add(
          'execution-status',
          'warning',
          'runtime-unknown-node',
          `Runtime evidence references unknown node "${runtimeNodeId}".`,
          'Remove stale runtime entries or re-materialize the workflow so node ids match.',
          { nodeId: runtimeNodeId },
        )
      }
    }

    for (const task of workflow.tasks ?? []) {
      const status = task.status ?? 'unknown'
      if (status !== 'succeeded') {
        add(
          'execution-status',
          'error',
          'task-not-succeeded',
          `Task "${task.id}"${task.nodeId ? ` for node "${task.nodeId}"` : ''} has status "${status}", not "succeeded".`,
          'Retry failed or pending tasks; every task must finish with status "succeeded".',
          task.nodeId ? { nodeId: task.nodeId } : {},
        )
      }
      if (task.nodeId && !nodeById.has(task.nodeId)) {
        add(
          'execution-status',
          'error',
          'task-unknown-node',
          `Task "${task.id}" references node "${task.nodeId}" which does not exist in the workflow.`,
          'Point the task at an existing node id or remove the stale task record.',
          { nodeId: task.nodeId },
        )
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 3 — shot-parameters
  // -------------------------------------------------------------------------
  const { allowedAspectRatios, minPromptLength, maxPromptLength } = resolved
  const minDuration = resolved.minShotDurationSeconds
  const maxDuration = resolved.maxShotDurationSeconds

  if (project) {
    if (!allowedAspectRatios.includes(project.aspectRatio)) {
      add(
        'shot-parameters',
        'error',
        'project-aspect-ratio-invalid',
        `Project aspect ratio "${project.aspectRatio}" is not one of ${allowedAspectRatios.join(', ')}.`,
        'Normalize the project aspect ratio to one of the supported values.',
      )
    }
  } else if (videoNodes.length > 0) {
    add(
      'shot-parameters',
      'warning',
      'project-missing',
      'The snapshot has no project block; aspect-ratio and duration checks rely on node config only.',
      'Include `project` when building the QA snapshot for full checks.',
    )
  }

  for (const node of nodes) {
    if (node.type === 'video' || node.type === 'image') {
      const prompt = node.config.prompt?.trim() ?? ''
      if (!prompt) {
        add(
          'shot-parameters',
          'error',
          'prompt-empty',
          `${node.type === 'video' ? 'Video' : 'Image'} node "${node.id}" has an empty prompt.`,
          'Write a concrete visual prompt and re-materialize the workflow.',
          { nodeId: node.id },
        )
      } else if (prompt.length < minPromptLength) {
        add(
          'shot-parameters',
          'error',
          'prompt-too-short',
          `${node.type === 'video' ? 'Video' : 'Image'} node "${node.id}" prompt is ${prompt.length} chars, below the minimum of ${minPromptLength}.`,
          `Expand the prompt to at least ${minPromptLength} characters with subject, action and style details.`,
          { nodeId: node.id },
        )
      } else if (prompt.length > maxPromptLength) {
        add(
          'shot-parameters',
          'error',
          'prompt-too-long',
          `${node.type === 'video' ? 'Video' : 'Image'} node "${node.id}" prompt is ${prompt.length} chars, above the maximum of ${maxPromptLength}.`,
          `Shorten the prompt to at most ${maxPromptLength} characters; move reusable rules into keepRules.`,
          { nodeId: node.id },
        )
      }
    }

    if (node.type === 'audio') {
      const script = node.config.script?.trim() ?? ''
      if (!script) {
        add(
          'shot-parameters',
          'error',
          'audio-script-empty',
          `Audio node "${node.id}" has an empty TTS script.`,
          'Provide the dialogue script or drop the audio node for silent shots.',
          { nodeId: node.id },
        )
      }
    }

    if (node.type !== 'video') {
      continue
    }

    const aspectRatio = node.config.aspect_ratio?.trim()
    if (!aspectRatio) {
      add(
        'shot-parameters',
        'error',
        'video-aspect-ratio-missing',
        `Video node "${node.id}" has no aspect ratio.`,
        'Set config.aspect_ratio to the project aspect ratio.',
        { nodeId: node.id },
      )
    } else if (!allowedAspectRatios.includes(aspectRatio)) {
      add(
        'shot-parameters',
        'error',
        'video-aspect-ratio-invalid',
        `Video node "${node.id}" aspect ratio "${aspectRatio}" is not one of ${allowedAspectRatios.join(', ')}.`,
        'Use one of the supported aspect ratios.',
        { nodeId: node.id },
      )
    } else if (project && aspectRatio !== project.aspectRatio) {
      add(
        'shot-parameters',
        'error',
        'video-aspect-ratio-mismatch',
        `Video node "${node.id}" aspect ratio "${aspectRatio}" differs from project aspect ratio "${project.aspectRatio}".`,
        'Re-materialize the workflow so every video node inherits the project aspect ratio.',
        { nodeId: node.id },
      )
    }

    const duration = node.config.duration
    if (typeof duration !== 'number' || !Number.isFinite(duration)) {
      add(
        'shot-parameters',
        'error',
        'video-duration-missing',
        `Video node "${node.id}" has no numeric duration.`,
        'Set config.duration from the planned shot duration.',
        { nodeId: node.id },
      )
    } else if (duration < minDuration || duration > maxDuration) {
      add(
        'shot-parameters',
        'error',
        'video-duration-out-of-range',
        `Video node "${node.id}" duration ${duration}s is outside the allowed range ${minDuration}-${maxDuration}s.`,
        `Plan the shot between ${minDuration}s and ${maxDuration}s.`,
        { nodeId: node.id },
      )
    }
  }

  if (Array.isArray(shots)) {
    if (videoNodes.length > 0 && shots.length !== videoNodes.length) {
      add(
        'shot-parameters',
        'error',
        'shot-count-mismatch',
        `Workflow has ${shots.length} shots but ${videoNodes.length} video nodes.`,
        'Re-materialize the workflow so every shot maps to exactly one video node.',
      )
    }

    for (const shot of shots) {
      const linkedId = shot.linkedNodeIds?.[0]
      const linkedNode = linkedId ? nodeById.get(linkedId) : undefined
      const refs = { shotId: shot.id, ...(linkedId ? { nodeId: linkedId } : {}) }

      const duration = shot.duration
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < minDuration || duration > maxDuration) {
        add(
          'shot-parameters',
          'error',
          'shot-duration-out-of-range',
          `Shot "${shot.id}" duration ${String(duration)}s is outside the allowed range ${minDuration}-${maxDuration}s.`,
          `Adjust the shot duration to ${minDuration}-${maxDuration} seconds.`,
          refs,
        )
      }

      if (
        linkedNode?.type === 'video'
        && typeof linkedNode.config.duration === 'number'
        && typeof duration === 'number'
        && Math.abs(linkedNode.config.duration - duration) > 1e-6
      ) {
        add(
          'shot-parameters',
          'error',
          'shot-node-duration-mismatch',
          `Shot "${shot.id}" duration ${duration}s does not match linked video node "${linkedNode.id}" duration ${linkedNode.config.duration}s.`,
          'Set the video node duration from the shot plan so schedule and graph agree.',
          refs,
        )
      }

      if (!shot.promptDraft?.trim()) {
        add(
          'shot-parameters',
          'warning',
          'shot-prompt-draft-empty',
          `Shot "${shot.id}" has an empty promptDraft.`,
          'Keep the planned render prompt on the shot so the video node prompt stays traceable.',
          refs,
        )
      }
    }

    if (
      project
      && project.targetDuration > 0
      && (project.targetDuration === 30 || project.targetDuration === 60)
      && !project.referenceVideoUrl?.trim()
      && project.workflowMode !== 'ai_short_reference_fixed'
      && project.workflowMode !== 'ai_short_video_inspired'
      && shots.length > 0
    ) {
      const expected = Math.max(5, Math.ceil(project.targetDuration / shots.length))
      for (const shot of shots) {
        if (typeof shot.duration === 'number' && Math.abs(shot.duration - expected) > 1e-6) {
          const linkedId = shot.linkedNodeIds?.[0]
          add(
            'shot-parameters',
            'error',
            'shot-duration-unexpected',
            `Shot "${shot.id}" is ${shot.duration}s but a ${project.targetDuration}s story split into ${shots.length} shots requires ${expected}s per shot.`,
            `Re-plan the shot durations to ${expected}s each.`,
            { shotId: shot.id, ...(linkedId ? { nodeId: linkedId } : {}) },
          )
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 4 — character-references
  // -------------------------------------------------------------------------
  const characterById = new Map<string, WorkflowCharacter>()
  const characterIdsByName = new Map<string, string[]>()
  const characterNames: string[] = []
  for (const character of characters) {
    const name = character.name.trim()
    if (!name) continue
    characterById.set(character.id, character)
    if (!characterIdsByName.has(name)) {
      characterNames.push(name)
      characterIdsByName.set(name, [])
    }
    characterIdsByName.get(name)!.push(character.id)
  }
  const knownLabels = [...characterNames].sort((a, b) => b.length - a.length)
  const shotByVideoNodeId = new Map<string, StoryboardShot>()
  for (const shot of shots ?? []) {
    for (const nodeId of shot.linkedNodeIds ?? []) {
      if (videoNodeIds.has(nodeId) && !shotByVideoNodeId.has(nodeId)) {
        shotByVideoNodeId.set(nodeId, shot)
      }
    }
  }

  const injectedCharactersForShot = (shot: StoryboardShot | undefined): WorkflowCharacter[] => {
    if (!shot) return []
    const seen = new Set<string>()
    const injected: WorkflowCharacter[] = []
    for (const characterId of shot.characterIds ?? []) {
      if (seen.has(characterId)) continue
      seen.add(characterId)
      const character = characterById.get(characterId)
      if (character && character.name.trim()) {
        injected.push(character)
      }
      if (injected.length >= resolved.maxCharacterReferences) break
    }
    return injected
  }

  if (charactersProvided && Array.isArray(shots)) {
    for (const shot of shots) {
      const linkedId = shot.linkedNodeIds?.[0]
      for (const characterId of shot.characterIds ?? []) {
        if (!characterById.has(characterId)) {
          add(
            'character-references',
            'error',
            'character-binding-unknown',
            `Shot "${shot.id}" binds character id "${characterId}" which is not declared in workflow.characters.`,
            'Declare the character (with reference images) or remove the dangling id from shot.characterIds.',
            { shotId: shot.id, ...(linkedId ? { nodeId: linkedId } : {}) },
          )
        }
      }
    }
  }

  for (const node of videoNodes) {
    const prompt = node.config.prompt ?? ''
    const imageUrls = node.config.image_urls ?? []
    const shot = shotByVideoNodeId.get(node.id)
    const isCharacterInjectedGraph = node.config.mode === 'image-reference'
    const injectedCharacters = isCharacterInjectedGraph ? injectedCharactersForShot(shot) : []

    // Every {{nodeId.field}} in the reference-image slots must point at a real node; when runtime
    // evidence is supplied, that node must also have succeeded. Otherwise the prompt's @图片N
    // tokens address an image that will never exist, even though the arrays line up.
    const seenPlaceholders = new Set<string>()
    for (const field of ['image_url', 'image_urls'] as const) {
      const value = node.config[field]
      const values = Array.isArray(value) ? value : [value]
      for (const candidate of values) {
        for (const placeholder of collectImagePlaceholders(candidate)) {
          if (seenPlaceholders.has(placeholder)) continue
          seenPlaceholders.add(placeholder)

          const targetId = placeholderNodeId(placeholder)
          const targetNode = nodeById.get(targetId)
          const targetRuntime = targetNode ? runtime?.[targetId] : undefined
          const unresolved = !targetNode
            || (runtimeProvided && (!targetRuntime || targetRuntime.status !== 'succeeded'))
          if (!unresolved) continue

          const reason = !targetNode
            ? `node "${targetId}" does not exist in the workflow`
            : !targetRuntime
              ? `node "${targetId}" has no runtime record`
              : `node "${targetId}" has status "${targetRuntime.status ?? 'unknown'}"`
          add(
            'character-references',
            'error',
            'character-reference-unresolved',
            `Video node "${node.id}" references ${placeholder} in config.${field} but ${reason}.`,
            'Resolve the reference to a materialized, succeeded node, or drop the placeholder from image_url / image_urls before submitting the node.',
            { nodeId: node.id, ...(shot ? { shotId: shot.id } : {}) },
          )
        }
      }
    }

    const indexToLabels = new Map<number, string>()
    const labelToIndices = new Map<string, number>()

    let cursor = 0
    while (cursor < prompt.length) {
      const tokenStart = prompt.indexOf(TOKEN_PREFIX, cursor)
      if (tokenStart < 0) break
      const digitsStart = tokenStart + TOKEN_PREFIX.length
      let digitsEnd = digitsStart
      while (digitsEnd < prompt.length && prompt[digitsEnd]! >= '0' && prompt[digitsEnd]! <= '9') {
        digitsEnd += 1
      }
      const digits = prompt.slice(digitsStart, digitsEnd)
      if (!digits) {
        cursor = digitsEnd
        continue
      }
      const tokenIndex = Number(digits)
      const { label, known } = readTokenLabel(prompt, digitsEnd, knownLabels)
      cursor = digitsEnd + Math.max(1, label.length)

      if (!Number.isInteger(tokenIndex) || tokenIndex < 1) {
        add(
          'character-references',
          'error',
          'character-reference-invalid-index',
          `Video node "${node.id}" contains an invalid reference token "${TOKEN_PREFIX}${digits}".`,
          'Re-run rewritePromptRefs so tokens are numbered from @图片1.',
          { nodeId: node.id },
        )
        continue
      }

      if (tokenIndex > imageUrls.length) {
        add(
          'character-references',
          'error',
          'character-reference-dangling',
          `Video node "${node.id}" prompt references ${TOKEN_PREFIX}${tokenIndex}${label} but the node only has ${imageUrls.length} reference image(s) in image_urls.`,
          'Re-materialize the workflow or run rewritePromptRefs so @图片N matches the image_urls array strictly.',
          { nodeId: node.id },
        )
      }

      if (charactersProvided && !known) {
        add(
          'character-references',
          'error',
          'character-reference-unknown',
          `Video node "${node.id}" prompt references unknown character "${label || `(empty after ${TOKEN_PREFIX}${tokenIndex})`}".`,
          'Only reference declared characters (or 项目参考) in @图片N tokens; check rewritePromptRefs input.',
          { nodeId: node.id },
        )
      }

      const previousLabel = indexToLabels.get(tokenIndex)
      if (previousLabel !== undefined && previousLabel !== label) {
        add(
          'character-references',
          'error',
          'character-reference-index-conflict',
          `Video node "${node.id}" maps ${TOKEN_PREFIX}${tokenIndex} to both "${previousLabel}" and "${label}".`,
          'One reference slot can only hold one character; re-materialize the reference order.',
          { nodeId: node.id },
        )
      } else {
        indexToLabels.set(tokenIndex, label)
      }

      const previousIndex = labelToIndices.get(label)
      if (previousIndex !== undefined && previousIndex !== tokenIndex) {
        add(
          'character-references',
          'error',
          'character-reference-name-conflict',
          `Video node "${node.id}" references "${label}" at both ${TOKEN_PREFIX}${previousIndex} and ${TOKEN_PREFIX}${tokenIndex}.`,
          'Each character must occupy exactly one reference slot aligned with image_urls.',
          { nodeId: node.id },
        )
      } else {
        labelToIndices.set(label, tokenIndex)
      }

      if (label === PROJECT_REFERENCE_LABEL || !known) {
        continue
      }

      const boundCharacterIds = shot?.characterIds ?? []
      const matchingIds = characterIdsByName.get(label) ?? []
      const isBound = matchingIds.some((id) => boundCharacterIds.includes(id))

      if (shot && charactersProvided && !isBound) {
        add(
          'character-references',
          'error',
          'character-reference-unbound',
          `Video node "${node.id}" references character "${label}" but its shot "${shot.id}" does not bind that character.`,
          'Align shot.characterIds with the characters actually present in the prompt, then re-materialize.',
          { nodeId: node.id, shotId: shot.id },
        )
        continue
      }

      if (isCharacterInjectedGraph) {
        const expectedPosition = injectedCharacters.findIndex((character) => character.name.trim() === label)
        if (expectedPosition >= 0 && expectedPosition + 1 !== tokenIndex) {
          add(
            'character-references',
            'error',
            'character-reference-order',
            `Video node "${node.id}" puts "${label}" at ${TOKEN_PREFIX}${tokenIndex} but the injected character cards place it at ${TOKEN_PREFIX}${expectedPosition + 1}.`,
            'Order characters by shot.characterIds when building the reference order so @图片N matches image_urls.',
            { nodeId: node.id },
          )
        }
      }
    }

    if (isCharacterInjectedGraph) {
      const boundCharacterIds = shot?.characterIds ?? []
      if (boundCharacterIds.length > resolved.maxCharacterReferences) {
        add(
          'character-references',
          'warning',
          'character-budget-exceeded',
          `Shot "${shot?.id ?? node.id}" binds ${boundCharacterIds.length} characters but only ${resolved.maxCharacterReferences} character reference slots are available.`,
          'Split the shot or move minor characters out of characterIds; remaining slots are reserved for project references.',
          { nodeId: node.id, ...(shot ? { shotId: shot.id } : {}) },
        )
      }

      if (imageUrls.length < injectedCharacters.length) {
        add(
          'character-references',
          'error',
          'character-image-missing',
          `Video node "${node.id}" binds ${injectedCharacters.length} character(s) but image_urls only carries ${imageUrls.length} reference image(s).`,
          'Re-materialize so every bound character card is injected into image_urls before the video model call.',
          { nodeId: node.id },
        )
      }

      injectedCharacters.forEach((character, position) => {
        const expectedToken = `${TOKEN_PREFIX}${position + 1}${character.name.trim()}`
        if (!prompt.includes(expectedToken)) {
          add(
            'character-references',
            'error',
            'character-reference-missing',
            `Video node "${node.id}" binds character "${character.name}" but its prompt is missing ${expectedToken}.`,
            `Re-materialize or run rewritePromptRefs so ${expectedToken} is aligned with image_urls[${position}].`,
            { nodeId: node.id },
          )
        }
      })
    }

    for (const name of characterNames) {
      if (prompt.includes(`@${name}`)) {
        add(
          'character-references',
          'warning',
          'character-reference-unrewritten',
          `Video node "${node.id}" prompt still contains a bare "@${name}" reference.`,
          'Run rewritePromptRefs on the prompt so every character mention becomes @图片N角色名.',
          { nodeId: node.id },
        )
      }
    }
    if (prompt.includes(`@${PROJECT_REFERENCE_LABEL}`)) {
      add(
        'character-references',
        'warning',
        'character-reference-unrewritten',
        `Video node "${node.id}" prompt still contains a bare "@${PROJECT_REFERENCE_LABEL}" reference.`,
        'Run rewritePromptRefs on the prompt so project references become @图片N项目参考.',
        { nodeId: node.id },
      )
    }
  }

  if (charactersProvided && characters.length > 0) {
    for (const character of characters) {
      const name = character.name.trim()
      if (!name) continue
      const boundByShot = (shots ?? []).some((shot) => (shot.characterIds ?? []).includes(character.id))
      const mentionedInPrompt = nodes.some(
        (node) => (node.type === 'video' || node.type === 'image')
          && typeof node.config.prompt === 'string'
          && node.config.prompt.includes(name),
      )
      if (!boundByShot && !mentionedInPrompt) {
        add(
          'character-references',
          'warning',
          'character-orphan',
          `Character "${name}" (${character.id}) is declared but not bound to any shot or referenced in any prompt.`,
          'Remove the unused character from the cast or bind it to the shots where it appears.',
        )
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 5 — compose-graph
  // -------------------------------------------------------------------------
  if (composeNodes.length === 0) {
    if (resolved.requireCompose ?? videoNodes.length > 1) {
      add(
        'compose-graph',
        'error',
        'compose-missing',
        `The workflow has ${videoNodes.length} video nodes but no compose node.`,
        'Add a compose node (compose_mode: "concat") and connect every video node in shot order.',
      )
    }
  } else if (composeNodes.length > 1) {
    add(
      'compose-graph',
      'error',
      'compose-duplicate',
      `The workflow has ${composeNodes.length} compose nodes; the final export is ambiguous.`,
      'Keep exactly one compose node and route every video node into it.',
    )
  } else {
    const composeNode = composeNodes[0]!
    const orderedVideoIds = resolveOrderedVideoNodeIds(videoNodes, shots, videoNodeIds)
    const expectedUniqueIds = [...new Set(orderedVideoIds)]
    const inputIds = (composeNode.config.inputNodeIds ?? []).filter((id): id is string => typeof id === 'string')

    if (videoNodes.length === 0) {
      add(
        'compose-graph',
        'error',
        'compose-no-video-inputs',
        `Compose node "${composeNode.id}" has no video nodes to concatenate.`,
        'Materialize at least one video node before composing.',
        { nodeId: composeNode.id },
      )
    }

    const unknownInputs = inputIds.filter((id) => !nodeById.has(id))
    if (unknownInputs.length > 0) {
      add(
        'compose-graph',
        'error',
        'compose-input-unknown',
        `Compose node "${composeNode.id}" lists unknown input node(s): ${unknownInputs.join(', ')}.`,
        'Re-materialize the compose node so inputNodeIds only reference existing nodes.',
        { nodeId: composeNode.id },
      )
    }

    const duplicateInputs = inputIds.filter((id, index) => inputIds.indexOf(id) !== index)
    if (duplicateInputs.length > 0) {
      add(
        'compose-graph',
        'error',
        'compose-input-duplicate',
        `Compose node "${composeNode.id}" lists duplicate input(s): ${[...new Set(duplicateInputs)].join(', ')}.`,
        'List each video node exactly once in inputNodeIds.',
        { nodeId: composeNode.id },
      )
    }

    if (
      inputIds.length !== orderedVideoIds.length
      || inputIds.some((id, index) => id !== orderedVideoIds[index])
    ) {
      add(
        'compose-graph',
        'error',
        'compose-input-order',
        `Compose node "${composeNode.id}" inputs [${inputIds.join(', ')}] do not match the expected shot order [${orderedVideoIds.join(', ')}].`,
        'Set config.inputNodeIds to the video node ids in shot order and keep edges in the same order.',
        { nodeId: composeNode.id },
      )
    }

    const composeMode: string | undefined = composeNode.config.compose_mode
    if (composeMode !== undefined && composeMode !== 'concat') {
      add(
        'compose-graph',
        'error',
        'compose-mode-invalid',
        `Compose node "${composeNode.id}" uses unsupported compose_mode "${composeMode}".`,
        'Use compose_mode: "concat".',
        { nodeId: composeNode.id },
      )
    }

    const incomingSources = edges
      .filter((edge) => edge.targetNodeId === composeNode.id)
      .map((edge) => edge.sourceNodeId)
    const missingEdgeSources = expectedUniqueIds.filter((id) => !incomingSources.includes(id))
    if (missingEdgeSources.length > 0) {
      add(
        'compose-graph',
        'error',
        'compose-edge-missing',
        `Compose node "${composeNode.id}" is missing incoming edge(s) from: ${missingEdgeSources.join(', ')}.`,
        'Add an edge from every video node to the compose node.',
        { nodeId: composeNode.id },
      )
    }
    if (
      missingEdgeSources.length === 0
      && (incomingSources.length !== expectedUniqueIds.length
        || incomingSources.some((id, index) => id !== expectedUniqueIds[index]))
    ) {
      add(
        'compose-graph',
        'error',
        'compose-edge-order',
        `Compose node "${composeNode.id}" incoming edges [${incomingSources.join(', ')}] are not in shot order [${expectedUniqueIds.join(', ')}].`,
        'Order compose edges by shot order, or remove extra edges pointing into the compose node.',
        { nodeId: composeNode.id },
      )
    }

    if (runtimeProvided) {
      for (const inputId of expectedUniqueIds) {
        const inputRuntime = runtime[inputId]
        const inputOutput = pickRuntimeOutputUrl(inputRuntime)
        const inputValid = inputOutput
          ? (resolved.validateOutputUrl ? resolved.validateOutputUrl(inputOutput, nodeById.get(inputId)!) : defaultIsValidOutputUrl(inputOutput))
          : false
        if (!inputRuntime || inputRuntime.status !== 'succeeded' || !inputValid) {
          add(
            'compose-graph',
            'error',
            'compose-input-not-ready',
            `Compose input node "${inputId}" has not produced a succeeded, valid output.`,
            'Regenerate and fix the input node first; compose may only consume passed nodes.',
            { nodeId: inputId },
          )
        }
      }

      const composeRuntime = runtime[composeNode.id]
      const composeOutput = pickRuntimeOutputUrl(composeRuntime)
      const composeValid = composeOutput
        ? (resolved.validateOutputUrl ? resolved.validateOutputUrl(composeOutput, composeNode) : defaultIsValidOutputUrl(composeOutput))
        : false
      if (!composeRuntime || composeRuntime.status !== 'succeeded' || !composeValid) {
        add(
          'compose-graph',
          'error',
          'compose-output-missing',
          `Compose node "${composeNode.id}" has no succeeded final export yet.`,
          'Run compose after every input has passed, then write runtime[composeId].outputUrl.',
          { nodeId: composeNode.id },
        )
      }
    }
  }

  // -------------------------------------------------------------------------
  // Report assembly
  // -------------------------------------------------------------------------
  const missingRuntimeMode = !runtimeProvided

  const rules: QaRuleResult[] = QA_RULES.map((definition) => {
    const ruleIssues = issues.filter((issue) => issue.ruleId === definition.ruleId)
    const errors = countBy(ruleIssues, (issue) => issue.severity === 'error')
    const warnings = ruleIssues.length - errors
    return {
      ruleId: definition.ruleId,
      title: definition.title,
      passed: errors === 0,
      skipped: missingRuntimeMode && skippedRules.has(definition.ruleId),
      errors,
      warnings,
      issues: ruleIssues,
    }
  })

  const errors = countBy(issues, (issue) => issue.severity === 'error')
  const warnings = issues.length - errors
  const score = Math.max(
    0,
    Math.min(100, roundScore(100 - errors * resolved.errorPenalty - warnings * resolved.warningPenalty)),
  )

  return {
    passed: errors === 0,
    score,
    issues,
    rules,
    stats: {
      nodes: nodes.length,
      videoNodes: videoNodes.length,
      imageNodes: imageNodes.length,
      audioNodes: audioNodes.length,
      composeNodes: composeNodes.length,
      errors,
      warnings,
    },
  }
}

function resolveOrderedVideoNodeIds(
  videoNodes: WorkflowNode[],
  shots: StoryboardShot[] | undefined,
  videoNodeIds: Set<string>,
): string[] {
  if (Array.isArray(shots) && shots.length > 0) {
    const linked: string[] = []
    for (const shot of shots) {
      const linkedId = shot.linkedNodeIds?.[0]
      if (linkedId && videoNodeIds.has(linkedId) && !linked.includes(linkedId)) {
        linked.push(linkedId)
      }
    }
    if (linked.length === videoNodes.length) {
      return linked
    }
  }
  return videoNodes.map((node) => node.id)
}
