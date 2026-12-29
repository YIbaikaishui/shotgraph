/**
 * Deterministic rerun planner — decides which executable nodes a host may reuse after an attempt
 * failed or its inputs changed. Pure: no clock, randomness, filesystem or network; it never runs
 * generation and never writes attempt history.
 *
 * Reuse is an explicit, caller-supplied decision: a node is reused only when the supplied attempt
 * for the same workflow, stage and node fingerprint says it succeeded with a non-empty artifact
 * URL. It is an input-identity check, not a guarantee that regenerating gives the same bytes or
 * that a recorded URL is still reachable — see docs/qa-verifiers.md.
 */
import { createHash } from 'node:crypto'

import { ShotgraphError } from '../shared/errors'
import type { WorkflowNode } from '../shared/workflow-types'
import type {
  QaAttempt,
  QaAttemptOutputField,
  QaAttemptRetry,
  QaNodeRetry,
  QaNodeRuntime,
  QaPlanWorkflowPayload,
  QaReport,
  QaRerunNodePlan,
  QaRerunPlan,
  QaRerunPlanOptions,
  QaRerunReason,
  QaRerunReasonDetail,
  QaReusePolicy,
} from './types'
import { pickRuntimeOutputUrl } from './verify'

const PLANNER_TAG = 'shotgraph.qa.rerun-plan.v1'
const EXECUTABLE_NODE_TYPES = new Set(['image', 'video', 'audio', 'compose'])
const REUSE_POLICIES = new Set<QaReusePolicy>(['never', 'same-inputs'])
const OUTPUT_FIELDS: readonly QaAttemptOutputField[] = ['output_url', 'video_url', 'audio_url', 'image_url', 'url']
const PLACEHOLDER_PATTERN = /\{\{([^{}]*)\}\}/g
/** Execution-relevant `WorkflowNode.config` fields; titles, positions and descriptions are not hashed. */
const EXECUTION_CONFIG_FIELDS = new Set([
  'prompt', 'model', 'duration', 'resolution', 'mode', 'aspect_ratio', 'quality',
  'providerFallbackPolicy', 'image_url', 'image_urls', 'sourceVideoUrl', 'audio_url',
  'text_to_speech', 'script', 'tts_model', 'voice', 'speed', 'pitch', 'volume',
  'character', 'inputNodeIds', 'compose_mode',
])

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

interface ArtifactRef {
  /** Config field that holds the reference (with index for list fields). */
  field: string
  /** Referenced node id, when the value is a `{{...}}` placeholder. */
  targetId?: string
  /** Resolved artifact URL from the attempt, or the literal URL written in the config. */
  value: string
}

interface NodeIssue {
  code: 'invalid-reference' | 'dependency-cycle' | 'reference-missing' | 'compose-inputs-missing'
  message: string
  ref?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** JSON with lexicographically sorted object keys; undefined array entries become null. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? 'null' : encoded
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
  return `{${entries.join(',')}}`
}

function sha256(canonical: string): string {
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function reason(code: QaRerunReason, message: string, nodeId?: string): QaRerunReasonDetail {
  return nodeId === undefined ? { code, message } : { code, message, nodeId }
}

/** Primary artifact of a runtime entry, in the same lookup order as `pickRuntimeOutputUrl`. */
function primaryArtifact(runtime: QaNodeRuntime): { field: QaAttemptOutputField; value: string } | undefined {
  const primary = pickRuntimeOutputUrl(runtime)?.trim()
  if (!primary) return undefined
  const candidates: unknown[] = [
    runtime.outputUrl,
    runtime.outputs?.output_url,
    runtime.outputs?.video_url,
    runtime.outputs?.audio_url,
    runtime.outputs?.image_url,
    runtime.outputs?.url,
  ]
  const fields: QaAttemptOutputField[] = ['output_url', 'output_url', 'video_url', 'audio_url', 'image_url', 'url']
  for (const [index, value] of candidates.entries()) {
    if (typeof value === 'string' && value.trim() === primary) {
      return { field: fields[index]!, value: primary }
    }
  }
  return undefined
}

/** The recorded artifact a `{{nodeId.field}}` placeholder would resolve to; only succeeded nodes count. */
function resolveOutputField(runtime: QaNodeRuntime, field: string): string | undefined {
  if (runtime.status !== 'succeeded') return undefined
  if (field === 'output_url') return nonEmptyString(runtime.outputUrl) ?? nonEmptyString(runtime.outputs?.output_url)
  return nonEmptyString(runtime.outputs?.[field]) ?? nonEmptyString((runtime as unknown as Record<string, unknown>)[field])
}

function configArtifactRefs(node: WorkflowNode): Array<{ field: string; value: string }> {
  const refs: Array<{ field: string; value: string }> = []
  const single = nonEmptyString(node.config.image_url)
  if (single) refs.push({ field: 'image_url', value: single })
  for (const [index, url] of (node.config.image_urls ?? []).entries()) {
    if (nonEmptyString(url)) refs.push({ field: `image_urls[${index}]`, value: url })
  }
  for (const field of ['audio_url', 'sourceVideoUrl'] as const) {
    const value = nonEmptyString(node.config[field])
    if (value) refs.push({ field, value })
  }
  return refs
}

/**
 * SHA-256 fingerprint of one node's execution inputs. Upstream fingerprints cover edges; resolved
 * artifact URLs cover `{{nodeId.field}}` placeholders in `image_url`, `image_urls`, `audio_url`
 * and `sourceVideoUrl`, so replacing an upstream artifact invalidates the consumer. The attempt
 * number scopes reuse for a whole-workflow run (a re-run of the same graph is a new attempt; a
 * local retry keeps the number). `inputNodeIds` order is kept.
 */
export function nodeFingerprint(payload: QaPlanWorkflowPayload, nodeId: string, attemptNumber = 1): string {
  return fingerprintNode(payload, nodeId, attemptNumber, new Map())
}

/** Fingerprint memo: upstream digests already computed in this call (or a cycle marker). */
function fingerprintNode(
  payload: QaPlanWorkflowPayload,
  nodeId: string,
  attemptNumber: number,
  memo: Map<string, string>,
): string {
  if (!payload || !Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) {
    throw new ShotgraphError('INVALID_QA_TARGET', 'nodeFingerprint requires a workflow with nodes and edges arrays.')
  }
  if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'attemptNumber must be a positive integer.')
  }
  const memoKey = `${nodeId}\u0000${attemptNumber}`
  const cached = memo.get(memoKey)
  if (cached !== undefined && !cached.startsWith('visiting:')) return cached
  const node = payload.nodes.find((candidate) => candidate.id === nodeId)
  if (!node) {
    throw new ShotgraphError('INVALID_QA_TARGET', `nodeFingerprint: node "${nodeId}" does not exist in the workflow.`)
  }
  if (cached?.startsWith('visiting:')) {
    // Back edge: the node's digest depends on itself, so it has no well-defined value. The
    // caller folds this into its own edges; the cached marker is never returned as a digest.
    return 'cycle'
  }
  memo.set(memoKey, `visiting:${nodeId}`)
  const config = node.config as unknown as Record<string, unknown>
  const executionConfig: Record<string, JsonValue> = {}
  for (const field of Object.keys(config).sort()) {
    if (EXECUTION_CONFIG_FIELDS.has(field) && config[field] !== undefined) {
      executionConfig[field] = config[field] as JsonValue
    }
  }
  const inputRefs: Record<string, string> = {}
  for (const ref of configArtifactRefs(node)) inputRefs[ref.field] = ref.value
  const edges = payload.edges
    .filter((edge) => edge.targetNodeId === nodeId)
    .map((edge) => ({
      sourceNodeId: edge.sourceNodeId,
      sourceHandle: edge.sourceHandle ?? null,
      targetHandle: edge.targetHandle ?? null,
      sourceFingerprint: edge.sourceNodeId === nodeId
        ? `cycle:${nodeId}`
        : (() => {
            try {
              return fingerprintNode(payload, edge.sourceNodeId, attemptNumber, memo)
            } catch {
              return `unknown:${edge.sourceNodeId}`
            }
          })(),
    }))
    .sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : canonicalJson(a) > canonicalJson(b) ? 1 : 0))
  const digest = sha256(canonicalJson({
    tag: PLANNER_TAG,
    attemptNumber,
    nodeId,
    type: node.type,
    config: executionConfig,
    inputs: inputRefs,
    edges,
  }))
  memo.set(memoKey, digest)
  return digest
}

interface GraphDiagnosis {
  blockers: QaRerunReasonDetail[]
  issues: Map<string, NodeIssue[]>
  refs: Map<string, ArtifactRef[]>
  /** Direct producers of each node (incoming edge sources, sorted), used for affected-set expansion. */
  inputs: Map<string, string[]>
  /** Direct consumers of each node, in payload order.
   */
  dependents: Map<string, string[]>
}

function diagnoseGraph(payload: QaPlanWorkflowPayload, attempt: QaAttempt): GraphDiagnosis {
  const blockers: QaRerunReasonDetail[] = []
  const issues = new Map<string, NodeIssue[]>()
  const refs = new Map<string, ArtifactRef[]>()
  const addIssue = (nodeId: string, issue: NodeIssue): void => {
    const list = issues.get(nodeId) ?? []
    list.push(issue)
    issues.set(nodeId, list)
  }

  const nodeById = new Map<string, WorkflowNode>()
  const duplicates = new Set<string>()
  for (const node of payload.nodes) {
    if (nodeById.has(node.id)) duplicates.add(node.id)
    nodeById.set(node.id, node)
  }
  for (const duplicate of [...duplicates].sort()) {
    blockers.push(reason('dependency-cycle', `Node id "${duplicate}" is declared more than once; its execution and outputs are ambiguous.`, duplicate))
  }
  if (!isRecord(attempt.nodes)) {
    blockers.push(reason('attempt-invalid', `Attempt "${attempt.runId}" has no nodes record; its evidence cannot be read.`))
  }

  const outgoing = new Map<string, string[]>()
  for (const node of payload.nodes) {
    if (!outgoing.has(node.id)) outgoing.set(node.id, [])
  }
  const edgePairs = new Set<string>()
  const incomingSources = new Map<string, Set<string>>()
  for (const edge of payload.edges) {
    const key = `${edge.sourceNodeId}\u0000${edge.targetNodeId}`
    const sourceKnown = nodeById.has(edge.sourceNodeId)
    const targetKnown = nodeById.has(edge.targetNodeId)
    if (!sourceKnown) {
      blockers.push(reason('invalid-reference', `Edge "${edge.id}" starts at unknown node "${edge.sourceNodeId}".`))
      // The known target is claimed to consume an edge from a node that does not exist; its
      // inputs are not trustworthy, so it is blocked (and its downstream transitively).
      if (targetKnown) {
        addIssue(edge.targetNodeId, {
          code: 'invalid-reference',
          message: `Node "${edge.targetNodeId}" receives edge "${edge.id}" from unknown node "${edge.sourceNodeId}".`,
          ref: edge.id,
        })
      }
    }
    if (!targetKnown) {
      blockers.push(reason('invalid-reference', `Edge "${edge.id}" ends at unknown node "${edge.targetNodeId}".`))
      // The known source feeds an unknown consumer; it cannot be trusted as reusable either.
      if (sourceKnown) {
        addIssue(edge.sourceNodeId, {
          code: 'invalid-reference',
          message: `Node "${edge.sourceNodeId}" has edge "${edge.id}" to unknown node "${edge.targetNodeId}".`,
          ref: edge.id,
        })
      }
    }
    if (!sourceKnown || !targetKnown || edgePairs.has(key)) continue
    edgePairs.add(key)
    outgoing.get(edge.sourceNodeId)!.push(edge.targetNodeId)
    const sources = incomingSources.get(edge.targetNodeId) ?? new Set<string>()
    sources.add(edge.sourceNodeId)
    incomingSources.set(edge.targetNodeId, sources)
  }
  const sortedIncoming = new Map<string, string[]>()
  for (const node of payload.nodes) {
    sortedIncoming.set(node.id, [...(incomingSources.get(node.id) ?? [])].sort())
  }
  const sortedOutgoing = new Map<string, string[]>()
  for (const node of payload.nodes) {
    sortedOutgoing.set(node.id, (outgoing.get(node.id) ?? []).filter((targetId, index, list) => list.indexOf(targetId) === index))
  }

  // Dependency cycles: every cycle found by a depth-first walk is reported explicitly.
  const state = new Map<string, 'visiting' | 'done'>()
  const path: string[] = []
  const reported = new Set<string>()
  const visit = (nodeId: string): void => {
    state.set(nodeId, 'visiting')
    path.push(nodeId)
    for (const next of outgoing.get(nodeId) ?? []) {
      const status = state.get(next)
      if (status === 'visiting') {
        const cycle = path.slice(path.indexOf(next)).reverse()
        if (!reported.has(next)) {
          reported.add(next)
          const via = cycle.length === 1 ? 'depends on itself' : `is in dependency cycle ${[...cycle, next].join(' -> ')}`
          addIssue(next, { code: 'dependency-cycle', message: `Node "${next}" ${via}.`, ref: next })
        }
        continue
      }
      if (status === undefined) visit(next)
    }
    path.pop()
    state.set(nodeId, 'done')
  }
  for (const node of payload.nodes) {
    if (!state.has(node.id)) visit(node.id)
  }

  const resolveTemplate = (owner: WorkflowNode, field: string, rawValue: string): void => {
    const literal = rawValue.trim()
    if (!literal.includes('{{') && !literal.includes('}}')) {
      const list = refs.get(owner.id) ?? []
      list.push({ field, value: literal })
      refs.set(owner.id, list)
      return
    }
    const matches = [...literal.matchAll(PLACEHOLDER_PATTERN)]
    const remainder = literal.replace(PLACEHOLDER_PATTERN, '')
    if (matches.length === 0 || remainder.trim() !== '' || remainder.includes('{{') || remainder.includes('}}')) {
      addIssue(owner.id, {
        code: 'invalid-reference',
        message: `"${owner.id}" config.${field} has an invalid artifact template "${literal}"; use a full URL or a whole {{nodeId.artifact_field}} reference.`,
        ref: literal,
      })
      return
    }
    for (const match of matches) {
      const token = match[0]
      const inner = (match[1] ?? '').trim()
      const dot = inner.lastIndexOf('.')
      const targetId = dot > 0 ? inner.slice(0, dot).trim() : inner
      const outputField = dot > 0 ? inner.slice(dot + 1).trim() : 'output_url'
      const target = nodeById.get(targetId)
      if (!target) {
        addIssue(owner.id, {
          code: 'invalid-reference',
          message: `"${owner.id}" config.${field} references ${token}, but node "${targetId}" does not exist in the workflow.`,
          ref: token,
        })
        continue
      }
      if (!OUTPUT_FIELDS.includes(outputField as QaAttemptOutputField)) {
        addIssue(owner.id, {
          code: 'invalid-reference',
          message: `"${owner.id}" config.${field} references ${token}, but "${outputField}" is not a known artifact field.`,
          ref: token,
        })
        continue
      }
      const targetRuntime = isRecord(attempt.nodes) ? attempt.nodes[targetId] : undefined
      const resolved = targetRuntime && typeof targetRuntime === 'object' ? resolveOutputField(targetRuntime, outputField) : undefined
      if (resolved) {
        const list = refs.get(owner.id) ?? []
        list.push({ field, targetId, value: resolved })
        refs.set(owner.id, list)
        continue
      }
      if (target.type === 'text') {
        // A static text node is never executed, so no attempt can ever satisfy this placeholder.
        addIssue(owner.id, {
          code: 'invalid-reference',
          message: `"${owner.id}" config.${field} references ${token}, but "${targetId}" is a static text node and produces no artifact.`,
          ref: token,
        })
        continue
      }
      const why = !targetRuntime
        ? 'the attempt has no record for it'
        : targetRuntime.status !== 'succeeded'
          ? `its recorded status is "${targetRuntime.status ?? 'unknown'}"`
          : `the attempt recorded no non-empty ${outputField} for it`
      addIssue(owner.id, {
        code: 'reference-missing',
        message: `"${owner.id}" config.${field} needs artifact ${token} from "${targetId}", but ${why}.`,
        ref: token,
      })
    }
  }

  for (const node of payload.nodes) {
    for (const ref of configArtifactRefs(node)) resolveTemplate(node, ref.field, ref.value)
  }

  // Compose nodes: the explicit concat list must exist, be unique, have incoming edges in the same
  // order, and point at media-producing nodes (not text or another compose).
  for (const node of payload.nodes) {
    if (node.type !== 'compose') continue
    const inputs = node.config.inputNodeIds ?? []
    const seen = new Set<string>()
    const composeIssue = (issue: NodeIssue): void => addIssue(node.id, issue)
    if (inputs.length === 0) {
      composeIssue({ code: 'compose-inputs-missing', message: `Compose node "${node.id}" lists no inputNodeIds.` })
    }
    for (const [index, inputId] of inputs.entries()) {
      if (seen.has(inputId)) {
        composeIssue({ code: 'invalid-reference', message: `Compose node "${node.id}" lists "${inputId}" more than once in inputNodeIds.`, ref: inputId })
        continue
      }
      seen.add(inputId)
      const target = nodeById.get(inputId)
      if (!target) {
        composeIssue({ code: 'invalid-reference', message: `Compose node "${node.id}" inputNodeIds[${index}] references unknown node "${inputId}".`, ref: inputId })
      } else if (inputId === node.id) {
        composeIssue({ code: 'dependency-cycle', message: `Compose node "${node.id}" lists itself as an input.`, ref: inputId })
      } else if (target.type === 'text' || target.type === 'compose') {
        composeIssue({ code: 'invalid-reference', message: `Compose node "${node.id}" input "${inputId}" is a ${target.type} node, not a media-producing input.`, ref: inputId })
      } else if (!(outgoing.get(inputId) ?? []).includes(node.id)) {
        composeIssue({ code: 'compose-inputs-missing', message: `Compose node "${node.id}" input "${inputId}" has no edge to the compose node.`, ref: inputId })
      }
    }
    const incoming = payload.edges
      .filter((edge) => edge.targetNodeId === node.id && edgePairs.has(`${edge.sourceNodeId}\u0000${edge.targetNodeId}`))
      .map((edge) => edge.sourceNodeId)
    const uniqueIncoming = [...new Set(incoming)]
    for (const sourceId of uniqueIncoming) {
      if (seen.has(sourceId)) continue
      if (nodeById.get(sourceId)?.type === 'text') continue
      composeIssue({ code: 'invalid-reference', message: `Compose node "${node.id}" receives an edge from "${sourceId}", which is not in inputNodeIds, so concat order is ambiguous.`, ref: sourceId })
    }
    if (inputs.length > 0 && canonicalJson(incoming) !== canonicalJson(inputs) && inputs.every((id) => uniqueIncoming.includes(id))) {
      composeIssue({ code: 'invalid-reference', message: `Compose node "${node.id}" incoming edge order [${incoming.join(', ')}] differs from inputNodeIds order [${inputs.join(', ')}].`, ref: node.id })
    }
  }

  // Every structural node issue (cycle, dangling edge, malformed template, compose order...) blocks
  // the plan. A missing artifact for a still-valid `{{nodeId.field}}` placeholder is different:
  // the consuming node reruns (and propagates downstream), because missing history is a rerun
  // reason, not a structural error.
  const seenBlockers = new Set<string>()
  const pushBlocker = (detail: QaRerunReasonDetail): void => {
    const key = `${detail.code}\u0000${detail.nodeId ?? ''}\u0000${detail.message}`
    if (seenBlockers.has(key)) return
    seenBlockers.add(key)
    blockers.push(detail)
  }
  for (const blocker of [...blockers]) pushBlocker(blocker)
  for (const node of payload.nodes) {
    for (const issue of issues.get(node.id) ?? []) {
      if (issue.code === 'reference-missing') continue
      pushBlocker(reason(issue.code, issue.message, node.id))
    }
  }
  return { blockers, issues, refs, inputs: sortedIncoming, dependents: sortedOutgoing }
}

function assertPlanInputs(payload: QaPlanWorkflowPayload, attempt: QaAttempt): void {
  if (!payload || !Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) {
    throw new ShotgraphError('INVALID_QA_TARGET', 'planWorkflowRerun requires a workflow payload with nodes and edges arrays.')
  }
  if (!attempt || typeof attempt !== 'object' || !nonEmptyString(attempt.runId) || !nonEmptyString(attempt.workflowId)) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'planWorkflowRerun requires an attempt with non-empty runId and workflowId.')
  }
}

/**
 * Records the evidence of one node executed inside an attempt: the settled runtime entry plus
 * the fingerprint of the inputs that produced it, for the attempt's own number. Used both when an
 * attempt is first recorded and when a node is re-executed in place (a local retry keeps the
 * attempt number; only a new whole-workflow run bumps it). `inputs` are the resolved artifacts the
 * node consumed.
 */
export function recordNodeRetry(
  payload: QaPlanWorkflowPayload,
  retry: { nodeId: string; attemptNumber?: number; runtime: QaNodeRuntime; inputs?: Record<string, string> },
): QaNodeRetry {
  if (!retry || typeof retry !== 'object' || !nonEmptyString(retry.nodeId) || !retry.runtime || typeof retry.runtime !== 'object') {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'recordNodeRetry requires a nodeId and its runtime entry.')
  }
  const attemptNumber = retry.attemptNumber ?? 1
  const evidence: QaAttempt['nodes'][string] = {
    ...retry.runtime,
    fingerprint: nodeFingerprint(payload, retry.nodeId, attemptNumber),
    ...(retry.inputs && Object.keys(retry.inputs).length > 0 ? { inputs: { ...retry.inputs } } : {}),
  }
  return { nodeId: retry.nodeId, evidence }
}

/** One settled runtime entry, reduced to what a recorded attempt stores (no fingerprint / inputs). */
function recordedNode(entry: QaAttempt['nodes'][string]): QaAttempt['nodes'][string] {
  const { status, outputUrl, outputs, error, taskId } = entry
  return {
    status,
    ...(outputUrl !== undefined ? { outputUrl } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
  }
}

/**
 * Records the evidence for exactly the nodes one applied plan re-executed. Every node in `rerun`
 * must have a runtime entry (the host ran it); the settled fingerprints are computed for the
 * attempt's own number from the given payload and runtime, and resolved `inputs` come from the
 * recorded runtime itself (`resolveRecordedInputs`), so a compose export records the concat
 * artifacts it actually consumed. Nodes not listed contribute nothing — untouched records stay
 * as they were. A node whose recorded entry shows a failure gets `supersedes` so the replacement
 * is explicit; a failed node that was not re-executed keeps its failed record and keeps blocking.
 */
export function recordNodeRetries(
  payload: QaPlanWorkflowPayload,
  previous: QaAttempt,
  rerun: readonly string[],
  runtime: Record<string, QaNodeRuntime>,
): QaAttemptRetry {
  if (!previous || typeof previous !== 'object' || !nonEmptyString(previous.runId) || !nonEmptyString(previous.workflowId)) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'recordNodeRetries requires the attempt being retried.')
  }
  if (!runtime || typeof runtime !== 'object') {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'recordNodeRetries requires the runtime entries of the retried nodes.')
  }
  const attemptNumber = previous.attemptNumber ?? 1
  const settled: QaAttempt['nodes'] = {}
  for (const [nodeId, entry] of Object.entries(runtime)) {
    if (!entry || typeof entry !== 'object') {
      throw new ShotgraphError('INVALID_QA_ATTEMPT', `recordNodeRetries: runtime entry for "${nodeId}" is malformed.`)
    }
    settled[nodeId] = recordedNode(entry)
  }
  const inputs = resolveRecordedInputs(payload, settled)
  const nodes: QaAttempt['nodes'] = {}
  const supersedes: string[] = []
  for (const nodeId of rerun) {
    const entry = runtime[nodeId]
    if (!entry || typeof entry !== 'object') {
      throw new ShotgraphError('INVALID_QA_ATTEMPT', `Plan lists "${nodeId}" as rerun, but the host recorded no runtime entry for it.`)
    }
    const wasFailed = previous.nodes?.[nodeId] !== undefined && previous.nodes[nodeId]!.status !== 'succeeded'
    if (wasFailed && entry.status === 'succeeded') supersedes.push(`${nodeId}:failed`)
    nodes[nodeId] = recordNodeRetry(payload, {
      nodeId,
      attemptNumber,
      runtime: entry,
      inputs: inputs[nodeId],
    }).evidence
  }
  return {
    runId: previous.runId,
    workflowId: previous.workflowId,
    attemptNumber: previous.attemptNumber,
    nodes,
    ...(supersedes.length > 0 ? { supersedes } : {}),
  }
}

/**
 * Folds one applied plan into the attempt record, in place. A local retry is not a new workflow
 * attempt: `runId` and `attemptNumber` stay, untouched nodes keep their recorded entries
 * verbatim, and only nodes this plan re-executed contribute new evidence. If the applied plan
 * says it restructured the attempt (`resetNodes`), inherited entries are dropped instead — for
 * that case the host should start a new `QaAttempt` (new attempt number, fresh fingerprints).
 * A retry that names a superseded failed record must be for that same node, and the recorded
 * entry must actually have failed: a failure is never silently dropped or overwritten by a
 * different node's retry.
 */
export function carryForwardAttempt(previous: QaAttempt, applied: QaAttemptRetry): QaAttempt {
  if (!previous || typeof previous !== 'object' || !nonEmptyString(previous.runId) || !nonEmptyString(previous.workflowId)) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'carryForwardAttempt requires an attempt with non-empty runId and workflowId.')
  }
  if (!applied || typeof applied !== 'object' || !nonEmptyString(applied.runId) || !nonEmptyString(applied.workflowId)) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'carryForwardAttempt requires the applied retry to name its runId and workflowId.')
  }
  if (applied.workflowId !== previous.workflowId) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `Applied retry belongs to workflow "${applied.workflowId}", not "${previous.workflowId}".`)
  }
  if (!Number.isSafeInteger(applied.attemptNumber ?? 1) || (applied.attemptNumber ?? 1) < 1) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `carryForwardAttempt: invalid attemptNumber ${String(applied.attemptNumber)}.`)
  }
  if (applied.attemptNumber !== undefined && previous.attemptNumber !== undefined && applied.attemptNumber !== previous.attemptNumber) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', `carryForwardAttempt keeps the attempt in place: attemptNumber ${applied.attemptNumber} differs from recorded ${previous.attemptNumber}; start a new QaAttempt instead.`)
  }
  if (!isRecord(applied.nodes)) {
    throw new ShotgraphError('INVALID_QA_ATTEMPT', 'carryForwardAttempt requires applied nodes to be a record.')
  }
  const recorded = isRecord(previous.nodes) ? previous.nodes : {}
  const nodes: QaAttempt['nodes'] = {}
  if (!applied.resetNodes) {
    for (const [nodeId, entry] of Object.entries(recorded)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) nodes[nodeId] = entry
    }
  }
  const superseded = new Set((applied.supersedes ?? []).map((entry) => String(entry)))
  for (const [nodeId, entry] of Object.entries(applied.nodes)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ShotgraphError('INVALID_QA_ATTEMPT', `carryForwardAttempt: applied evidence for "${nodeId}" is malformed.`)
    }
    const failedBefore = recorded[nodeId] !== undefined && recorded[nodeId]!.status !== 'succeeded'
    if (!applied.resetNodes && failedBefore && entry.status === 'succeeded' && !superseded.has(`${nodeId}:failed`)) {
      throw new ShotgraphError('INVALID_QA_ATTEMPT', `carryForwardAttempt: recorded failure of "${nodeId}" can only be replaced by an explicit supersession of "${nodeId}:failed".`)
    }
    nodes[nodeId] = entry
  }
  for (const history of superseded) {
    const [historyNodeId, historyStatus] = history.split(':', 2)
    if (!historyNodeId || historyStatus !== 'failed' || applied.nodes[historyNodeId] === undefined) {
      throw new ShotgraphError('INVALID_QA_ATTEMPT', `carryForwardAttempt: superseded history "${history}" must be replaced by new evidence for that same node.`)
    }
    if (recorded[historyNodeId]?.status === 'succeeded') {
      throw new ShotgraphError('INVALID_QA_ATTEMPT', `carryForwardAttempt: "${history}" names a succeeded record; only a recorded failure can be superseded.`)
    }
  }
  const attemptNumber = applied.attemptNumber ?? previous.attemptNumber
  return {
    ...previous,
    runId: applied.runId,
    workflowId: applied.workflowId,
    ...(attemptNumber !== undefined ? { attemptNumber } : {}),
    nodes,
  }
}

function recordedArtifact(runtime: QaNodeRuntime): string | undefined {
  // The recorded artifact a slot consumed, in the same lookup order the planner uses.
  const primary = primaryArtifact(runtime)
  if (!primary) return undefined
  const outputs = runtime.outputs as Record<string, unknown> | undefined
  return nonEmptyString(outputs?.[primary.field]) ?? nonEmptyString(runtime.outputUrl) ?? primary.value
}

/**
 * Resolves, from the attempt itself, which artifact URL each value-consuming slot of `payload`
 * would consume: `image_url`, `image_urls[i]`, `audio_url`, `sourceVideoUrl` (a `{{node.field}}`
 * placeholder resolves to the producer's recorded artifact and nothing else) and a compose's
 * `inputNodeIds[i]` (the recorded artifact of that slot's producer, in concat order). Missing or
 * failed producers resolve to nothing — never to a config value invented for the record.
 */
export function resolveRecordedInputs(payload: QaPlanWorkflowPayload, nodes: QaAttempt['nodes']): Record<string, Record<string, string>> {
  const mapping: Record<string, Record<string, string>> = {}
  const resolvePlaceholder = (value: string): string | undefined => {
    const match = /^\s*\{\{([^{}]+)\}\}\s*$/.exec(value)
    if (!match) return value.trim() || undefined
    const inner = match[1]!.trim()
    const dot = inner.lastIndexOf('.')
    const targetId = dot > 0 ? inner.slice(0, dot).trim() : inner
    const field = dot > 0 ? inner.slice(dot + 1).trim() : 'output_url'
    const entry = nodes[targetId]
    return entry ? resolveOutputField(entry, field) : undefined
  }
  for (const node of payload.nodes ?? []) {
    const inputs: Record<string, string> = {}
    const imageUrl = nonEmptyString(node.config.image_url)?.trim()
    if (imageUrl) {
      const value = resolvePlaceholder(imageUrl)
      if (value) inputs.image_url = value
    }
    for (const [index, url] of (node.config.image_urls ?? []).entries()) {
      const text = nonEmptyString(url)?.trim()
      if (!text) continue
      const value = resolvePlaceholder(text)
      if (value) inputs[`image_urls[${index}]`] = value
    }
    for (const field of ['audio_url', 'sourceVideoUrl'] as const) {
      const text = nonEmptyString(node.config[field])?.trim()
      if (!text) continue
      const value = field === 'sourceVideoUrl' ? text : resolvePlaceholder(text)
      if (value) inputs[field] = value
    }
    for (const [index, inputId] of (node.config.inputNodeIds ?? []).entries()) {
      const entry = nodes[inputId]
      const value = entry ? recordedArtifact(entry) : undefined
      if (value) inputs[`inputNodeIds[${index}]`] = value
    }
    if (Object.keys(inputs).length > 0) mapping[node.id] = inputs
  }
  return mapping
}

/**
 * Plans a selective rerun against an explicit attempt record. Same payload + attempt + report +
 * options always returns the same plan (no clock, randomness, or copied attempt timestamps).
 */
export function planWorkflowRerun(
  payload: QaPlanWorkflowPayload,
  attempt: QaAttempt,
  report?: QaReport,
  options?: QaRerunPlanOptions,
): QaRerunPlan {
  const reusePolicy = options?.reusePolicy ?? 'same-inputs'
  if (!REUSE_POLICIES.has(reusePolicy)) {
    throw new ShotgraphError('INVALID_QA_PLAN_OPTIONS', `reusePolicy must be "same-inputs" or "never"; received ${JSON.stringify(reusePolicy)}.`)
  }
  assertPlanInputs(payload, attempt)
  // A payload without its own stored id is the *edited* workflow being planned: its id is the
  // caller-supplied attempt's workflow id. An explicit payload.id must agree with the attempt;
  // any disagreement is an attempt-mismatch, never a reuse.
  const workflowId = nonEmptyString(payload.id) ?? attempt.workflowId
  const blockers: QaRerunReasonDetail[] = []
  const attemptMatchesWorkflow = !nonEmptyString(payload.id) || payload.id === attempt.workflowId
  if (!attemptMatchesWorkflow) {
    blockers.push(reason('attempt-mismatch', `Payload workflow "${payload.id}" does not match attempt "${attempt.runId}" recorded for workflow "${attempt.workflowId}".`))
  }
  // Reuse is only ever from the caller-supplied attempt for the same workflow. An attempt that
  // names another workflow is rejected outright: nothing in it may be reused or propagated.
  const attemptNumber = attempt.attemptNumber ?? 1
  if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) {
    blockers.push(reason('attempt-invalid', `Attempt "${attempt.runId}" has invalid attemptNumber ${String(attempt.attemptNumber)}; expected a positive integer.`))
  }

  const diagnosis = diagnoseGraph(payload, attempt)
  blockers.push(...diagnosis.blockers)

  const nodeById = new Map<string, WorkflowNode>()
  for (const node of payload.nodes) {
    if (!nodeById.has(node.id)) nodeById.set(node.id, node)
  }
  const fingerprints = new Map<string, string>()
  if (Number.isSafeInteger(attemptNumber) && attemptNumber >= 1) {
    for (const node of payload.nodes) {
      if (fingerprints.has(node.id) || node.type === 'text') continue
      fingerprints.set(node.id, nodeFingerprint(payload, node.id, attemptNumber))
    }
  }

  // A recorded primary artifact is only verifiable when it can be resolved from the attempt
  // itself; otherwise the fingerprint comparison below has nothing to compare against.
  const recordOf = (nodeId: string): QaAttempt['nodes'][string] | undefined => {
    if (!attemptMatchesWorkflow) return undefined
    if (!isRecord(attempt.nodes) || !Object.prototype.hasOwnProperty.call(attempt.nodes, nodeId)) return undefined
    const entry = attempt.nodes[nodeId]
    return entry && typeof entry === 'object' ? entry : undefined
  }

  const decisions = new Map<string, QaRerunNodePlan>()
  const syncReasons = (plan: QaRerunNodePlan): void => {
    plan.reasons = plan.details.map((entry) => entry.code)
  }
  // 1) Own evidence only: each node's status, artifact and QA attribution are decided here.
  for (const node of payload.nodes) {
    if (decisions.has(node.id)) continue
    const details: QaRerunReasonDetail[] = []
    const plan: QaRerunNodePlan = {
      nodeId: node.id,
      nodeType: node.type,
      // Until the fingerprint pass decides otherwise every executable node is `reuse`; only
      // own evidence (`rerun`/`blocked`) escalates it before propagation runs.
      action: 'reuse',
      reasons: [],
      details,
      fingerprint: fingerprints.get(node.id),
    }
    decisions.set(node.id, plan)
    if (!EXECUTABLE_NODE_TYPES.has(node.type)) {
      plan.action = 'blocked'
      details.push(reason('invalid-reference', `Node "${node.id}" has unsupported type ${JSON.stringify(node.type)}; it cannot be scheduled.`, node.id))
      syncReasons(plan)
      continue
    }
    if (!attemptMatchesWorkflow) {
      // Another workflow's attempt is never consulted: every executable node must run.
      details.push(reason('attempt-mismatch', `Attempt "${attempt.runId}" was recorded for workflow "${attempt.workflowId}", not "${workflowId}"; its evidence is not reused.`, node.id))
      plan.action = 'rerun'
      syncReasons(plan)
      continue
    }

    const ownIssues = diagnosis.issues.get(node.id) ?? []
    const runtime = recordOf(node.id)
    if (ownIssues.length > 0) {
      // A still-valid `{{nodeId.field}}` placeholder whose artifact is missing in this attempt is
      // a missing-history rerun (and still invalidates on input/policy changes); structural
      // problems block the node and everything that depends on it.
      const onlyMissingHistory = ownIssues.every((issue) => issue.code === 'reference-missing')
      for (const issue of ownIssues) {
        details.push(onlyMissingHistory
          ? reason('runtime-missing', issue.message, issue.ref)
          : reason(issue.code, issue.message, issue.ref))
      }
      plan.action = onlyMissingHistory ? 'rerun' : 'blocked'
    } else if (!isRecord(attempt.nodes)) {
      details.push(reason('attempt-invalid', `Attempt "${attempt.runId}" has no readable nodes record.`, node.id))
      plan.action = 'rerun'
    } else if (!runtime) {
      details.push(reason('runtime-missing', `Attempt "${attempt.runId}" has no runtime record for "${node.id}".`, node.id))
      plan.action = 'rerun'
    } else {
      if (nonEmptyString(runtime.fingerprint)) plan.recordedFingerprint = runtime.fingerprint
      if (runtime.status !== 'succeeded') {
        details.push(reason('status-not-succeeded', `Attempt "${attempt.runId}" recorded "${node.id}" as "${runtime.status ?? 'unknown'}", not "succeeded".`, node.id))
        plan.action = 'rerun'
      } else if (!primaryArtifact(runtime)) {
        details.push(reason('output-missing', `Attempt "${attempt.runId}" has no non-empty artifact URL for "${node.id}".`, node.id))
        plan.action = 'rerun'
      }
    }
    if (ownIssues.length > 0) {
      // Even when a placeholder target is missing history, the node's own record may show failure.
      if (runtime && runtime.status !== 'succeeded' && !details.some((entry) => entry.code === 'status-not-succeeded')) {
        details.push(reason('status-not-succeeded', `Attempt "${attempt.runId}" recorded "${node.id}" as "${runtime.status ?? 'unknown'}", not "succeeded".`, node.id))
      }
    }
    if (plan.action !== 'blocked' && reusePolicy === 'never') {
      details.push(reason('reuse-policy-never', `Reuse policy is "never"; "${node.id}" must run again.`, node.id))
      plan.action = 'rerun'
    }
    syncReasons(plan)
  }

  // 1b) A recorded fingerprint is only usable as evidence when the artifact URLs the record was
  //     computed from can be read back from the attempt. If a node's own record says succeeded
  //     yet has no readable artifact (e.g. a history copied with URLs stripped), its consumers
  //     cannot resolve it: they get runtime-missing instead of inheriting its fingerprint, and
  //     they rerun. A consumer that itself has a recorded fingerprint is only compared when its
  //     own inputs resolve; a consumer without its own record is a plain missing-history rerun.
  for (const node of payload.nodes) {
    const plan = decisions.get(node.id)!
    if (plan.action === 'blocked' || !EXECUTABLE_NODE_TYPES.has(node.type)) continue
    const producerIds = [
      ...(diagnosis.inputs.get(node.id) ?? []),
      ...(diagnosis.refs.get(node.id) ?? []).map((ref) => ref.targetId).filter((id): id is string => Boolean(id)),
    ]
    for (const producerId of new Set(producerIds)) {
      if (producerId === node.id) continue
      const producerPlan = decisions.get(producerId)
      if (!producerPlan || producerPlan.action === 'blocked') continue
      const producerRuntime = recordOf(producerId)
      if (producerRuntime && producerRuntime.status === 'succeeded' && primaryArtifact(producerRuntime)) continue
      // A producer with no record at all is a plain missing-history rerun of that producer
      // (runtime-missing on the producer, upstream-rerun on this consumer); only a producer that
      // *claims* success without a readable artifact poisons this consumer's recorded evidence.
      if (!producerRuntime || producerRuntime.status !== 'succeeded') continue
      if (plan.details.some((entry) => entry.code === 'runtime-missing' && entry.nodeId === producerId)) continue
      plan.details.push(reason('runtime-missing', `Attempt "${attempt.runId}" recorded no usable succeeded artifact for upstream node "${producerId}", so "${node.id}" cannot reuse a recorded input from it.`, producerId))
      // Its recorded fingerprint was computed over an input that can no longer be resolved.
      plan.recordedFingerprint = undefined
      plan.action = 'rerun'
      syncReasons(plan)
    }
  }

  // 2) Fingerprint comparison per node, against the attempt only. A node without its own
  //    recorded fingerprint or with a differing fingerprint becomes `rerun` here. `input-changed`
  //    is the node's own evidence (own config or an upstream input/artifact changed); a node that
  //    only fails because an ancestor changed gets `upstream-rerun` in step 3.
  for (const node of payload.nodes) {
    const plan = decisions.get(node.id)!
    if (plan.action === 'blocked' || !EXECUTABLE_NODE_TYPES.has(node.type)) continue
    const current = plan.fingerprint
    if (current === undefined) { plan.action = 'blocked'; continue }
    if (reusePolicy === 'never') {
      plan.action = 'rerun'
      continue
    }
    if (plan.recordedFingerprint === undefined) {
      // No recorded evidence at all: never backfill the fingerprint from the current config.
      // Only a node that has no own reason so far gets the explicit fingerprint-missing code.
      if (!plan.reasons.includes('runtime-missing') && !plan.reasons.includes('attempt-invalid') && !plan.reasons.includes('output-missing') && !plan.reasons.includes('status-not-succeeded')) {
        plan.details.unshift(reason('fingerprint-missing', `Attempt "${attempt.runId}" recorded no fingerprint for "${node.id}"; same inputs cannot be proven, so it is not reused.`, node.id))
        syncReasons(plan)
      }
      plan.action = 'rerun'
      continue
    }
    if (plan.recordedFingerprint !== current) {
      if (!plan.details.some((entry) => entry.code === 'input-changed')) {
        plan.details.unshift(reason('input-changed', `Inputs of "${node.id}" differ from attempt "${attempt.runId}" (own config or an upstream input/artifact changed).`, node.id))
        syncReasons(plan)
      }
      plan.action = 'rerun'
      continue
    }
    if (plan.details.length > 0) plan.action = 'rerun'
  }

  // 3) Directed propagation over edges: if a node reruns or is blocked, every node that depends
  //    on it must rerun too. `blocked` is the terminal state: nothing downstream of a blocker is
  //    scheduled. Seeds are nodes that are `rerun`/`blocked` for reasons of their own; consumers
  //    reached here get the explicit dependency reason. A consumer that was already flagged
  //    directly (own QA error, own status failure, own changed input) keeps its own reasons and
  //    additionally gets the dependency reason when an upstream node reruns.
  const consumerOf = (nodeId: string): string[] => {
    const ids = new Set<string>(diagnosis.dependents.get(nodeId) ?? [])
    for (const node of payload.nodes) {
      if ((diagnosis.refs.get(node.id) ?? []).some((ref) => ref.targetId === nodeId)) ids.add(node.id)
    }
    ids.delete(nodeId)
    return [...ids].sort()
  }
  const queue: string[] = [...decisions.keys()].filter((nodeId) => {
    const plan = decisions.get(nodeId)!
    if (!EXECUTABLE_NODE_TYPES.has(plan.nodeType)) return false
    return plan.action === 'blocked' || (plan.action === 'rerun' && plan.details.length > 0)
  })
  const expanded = new Set<string>()
  while (queue.length > 0) {
    const nodeId = queue.shift()!
    const upstream = decisions.get(nodeId)!
    const blocked = upstream.action === 'blocked'
    for (const targetId of consumerOf(nodeId)) {
      const target = decisions.get(targetId)
      if (!target || !EXECUTABLE_NODE_TYPES.has(target.nodeType) || target.action === 'blocked') continue
      const code = blocked ? 'upstream-blocked' : 'upstream-rerun'
      if (!target.details.some((entry) => entry.code === code && entry.nodeId === nodeId)) {
        target.details.push(reason(
          code,
          blocked
            ? `Upstream node "${nodeId}" is blocked, so "${targetId}" cannot run until the graph is fixed.`
            : `Upstream node "${nodeId}" will rerun, so "${targetId}" must rerun too.`,
          nodeId,
        ))
        syncReasons(target)
      }
      // A consumer of a blocked node is blocked; a consumer of a rerun node must rerun.
      if (blocked) target.action = 'blocked'
      else if (target.action === 'reuse') target.action = 'rerun'
      if (!expanded.has(targetId)) {
        expanded.add(targetId)
        queue.push(targetId)
      }
    }
  }

  // A compose record may also carry the exact resolved input map it consumed. If the current
  // resolution differs, the concat result is stale even when the recorded fingerprint matched.
  for (const node of payload.nodes) {
    const plan = decisions.get(node.id)!
    if (node.type !== 'compose' || plan.action === 'blocked' || !isRecord(attempt.nodes)) continue
    const recordedInputs = attempt.nodes[node.id]?.inputs
    if (!isRecord(recordedInputs)) continue
    // The current resolved inputs of a compose node are the artifacts its ordered inputs would
    // resolve to from this attempt: slot i consumes the artifact of inputNodeIds[i].
    const current: Record<string, string> = {}
    for (const [index, inputId] of (node.config.inputNodeIds ?? []).entries()) {
      const producer = nodeById.get(inputId)
      const producerRuntime = producer ? recordOf(inputId) : undefined
      if (!producer || !producerRuntime) continue
      const field = producerRuntime.status === 'succeeded' ? primaryArtifact(producerRuntime)?.field : undefined
      const value = (field === 'output_url' ? nonEmptyString(producerRuntime.outputUrl)?.trim() : undefined)
        ?? (field ? nonEmptyString(producerRuntime.outputs?.[field])?.trim() : undefined)
      if (value) current[`inputNodeIds[${index}]`] = value
    }
    const recordedKeys = Object.keys(recordedInputs)
    // Only slots recorded by the attempt can contradict it: a recorded slot whose current
    // resolved artifact differs (or no longer resolves) makes the export stale.
    const changed = recordedKeys
      .filter((key) => current[key] !== recordedInputs[key])
      .sort()[0]
    if (changed !== undefined) {
      plan.action = 'rerun'
      plan.details.unshift(reason('input-changed', `Compose "${node.id}" input ${changed} differs from the resolved inputs recorded in attempt "${attempt.runId}".`, node.id))
      syncReasons(plan)
      continue
    }
    // A slot the record never had an artifact for (its producer had failed) is only a change if
    // the current graph now resolves one for it: the recorded export was made without it.
    if (recordedKeys.length === 0) continue
    const newlyResolved = Object.keys(current)
      .filter((key) => current[key] !== undefined && recordedInputs[key] === undefined)
      .sort()[0]
    if (newlyResolved !== undefined) {
      plan.action = 'rerun'
      plan.details.unshift(reason('input-changed', `Compose "${node.id}" input ${newlyResolved} was not part of the recorded inputs in attempt "${attempt.runId}", but now resolves to an artifact.`, node.id))
      syncReasons(plan)
    }
  }

  // QA report attribution. Node-level errors force that node to rerun and propagate downstream.
  // Anything that cannot be tied to an executable node blocks the entire plan (valid=false).
  if (report !== undefined) {
    if (!report || !Array.isArray(report.issues) || !Array.isArray(report.rules)) {
      blockers.push(reason('qa-ambiguous-error', 'The supplied QA report is malformed; its errors cannot be attributed to nodes.'))
    } else {
      const errorIssues = report.issues.filter((entry) => entry.severity === 'error')
      for (const issue of errorIssues) {
        if (!issue.nodeId) {
          blockers.push(reason('qa-ambiguous-error', `QA error ${issue.code} (${issue.ruleId}) is workflow-level and cannot be attributed to a node: ${issue.message}`))
          continue
        }
        const node = nodeById.get(issue.nodeId)
        if (!node) {
          blockers.push(reason('qa-ambiguous-error', `QA error ${issue.code} (${issue.ruleId}) names unknown node "${issue.nodeId}": ${issue.message}`, issue.nodeId))
          continue
        }
        if (!EXECUTABLE_NODE_TYPES.has(node.type)) {
          blockers.push(reason('qa-ambiguous-error', `QA error ${issue.code} (${issue.ruleId}) names non-executable ${node.type} node "${node.id}": ${issue.message}`, node.id))
          continue
        }
        const plan = decisions.get(node.id)!
        if (plan.action === 'blocked') continue
        plan.action = 'rerun'
        if (!plan.details.some((entry) => entry.code === 'qa-error')) {
          plan.details.unshift(reason('qa-error', `QA error ${issue.code} (${issue.ruleId}) names "${node.id}": ${issue.message}`, node.id))
          syncReasons(plan)
        }
      }
      // Propagate node-attributed QA errors downstream: a node forced to rerun by the report
      // makes every consumer rerun, transitively. Upstream producers are never forced by it.
      // Consumers are found through edges and through config placeholders; when a consumer is
      // newly marked, it becomes a source for the next round.
      const sources = [...decisions.keys()].filter((nodeId) => decisions.get(nodeId)!.reasons.includes('qa-error'))
      const seenSources = new Set(sources)
      while (sources.length > 0) {
        const upstreamId = sources.shift()!
        const consumers = new Map<string, void>()
        for (const targetId of diagnosis.dependents.get(upstreamId) ?? []) consumers.set(targetId)
        for (const node of payload.nodes) {
          if (node.id === upstreamId) continue
          if ((diagnosis.refs.get(node.id) ?? []).some((ref) => ref.targetId === upstreamId)) consumers.set(node.id)
        }
        for (const targetId of consumers.keys()) {
          const targetPlan = decisions.get(targetId)
          if (!targetPlan || !EXECUTABLE_NODE_TYPES.has(targetPlan.nodeType) || targetPlan.action === 'blocked') continue
          if (targetPlan.reasons.includes('upstream-rerun')) continue
          targetPlan.action = 'rerun'
          targetPlan.details.unshift(reason('upstream-rerun', `Upstream node "${upstreamId}" has a QA error and must rerun, so "${targetId}" must rerun too.`, upstreamId))
          syncReasons(targetPlan)
          if (!seenSources.has(targetId)) {
            seenSources.add(targetId)
            sources.push(targetId)
          }
        }
      }
    }
  }

  const nodes = payload.nodes.filter((node) => EXECUTABLE_NODE_TYPES.has(node.type)).map((node) => decisions.get(node.id)!)
  const rerun = nodes.filter((node) => node.action === 'rerun').map((node) => node.nodeId)
  const reuse = nodes.filter((node) => node.action === 'reuse').map((node) => node.nodeId)
  const blocked = nodes.filter((node) => node.action === 'blocked').map((node) => node.nodeId)
  const skipped = payload.nodes.filter((node) => node.type === 'text').map((node) => node.id)
  return {
    runId: attempt.runId,
    workflowId,
    reusePolicy,
    valid: blockers.length === 0,
    blockers,
    rerun,
    reuse,
    blocked,
    skipped,
    nodes,
    counts: { nodes: nodes.length, rerun: rerun.length, reuse: reuse.length, blocked: blocked.length, skipped: skipped.length },
  }
}
