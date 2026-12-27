import type { ShortDramaReferenceSegment, ShortDramaStoryboardModelSelectionInput, StoryboardVideoPlanResult } from '../short-drama/types'
import type { ReferenceFixedSegment } from '../reference-fixed/types'
import type { LlmMessage, StartedWorkflowSummary } from '../shared/base-types'
import type { WorkflowCreatePayload } from '../shared/workflow-types'

/**
 * LLM port — bring your own model.
 *
 * `invokeStoryboardPlan` serves every text-only planning call (storyboard plan, character extraction,
 * new-story planning, reference-fixed segment prompts). `invokePlotParse` serves multimodal
 * reference-video analysis; when omitted it falls back to `invokeStoryboardPlan`.
 */
export interface LlmPort {
  invokeStoryboardPlan: (messages: LlmMessage[]) => Promise<string>
  invokePlotParse?: (messages: LlmMessage[]) => Promise<string>
}

/** Resolved view of an {@link LlmPort} with the optional multimodal method materialized. */
export interface ResolvedLlmPort {
  invokeStoryboardPlan: (messages: LlmMessage[]) => Promise<string>
  invokePlotParse: (messages: LlmMessage[]) => Promise<string>
}

/** Bind an {@link LlmPort} so methods keep their `this` and `invokePlotParse` always exists. */
export function resolveLlmPort(llm: LlmPort): ResolvedLlmPort {
  return {
    invokeStoryboardPlan: (messages) => llm.invokeStoryboardPlan(messages),
    invokePlotParse: (messages) => (
      llm.invokePlotParse ? llm.invokePlotParse(messages) : llm.invokeStoryboardPlan(messages)
    ),
  }
}

/**
 * Model-selection port — decides which video model each shot uses, estimates cost,
 * and validates the explicit model chosen for reference-fixed edits.
 */
export interface ModelSelectionPort {
  planStoryboardVideo: (
    input: ShortDramaStoryboardModelSelectionInput,
  ) => Promise<StoryboardVideoPlanResult>
  validateReferenceFixedModel: (input: {
    modelId: string
    preferredVideoResolution?: string
  }) => void | Promise<void>
}

export interface VideoProbeResult {
  durationMs: number
  width?: number
  height?: number
  aspectRatio: string
}

/** A segment handed to `MediaPort.clipSegments` (reference-video or reference-fixed segment). */
export type MediaSegmentInput = ShortDramaReferenceSegment | ReferenceFixedSegment

/** A clipped segment returned by `MediaPort.clipSegments`. */
export type MediaSegmentOutput = ShortDramaReferenceSegment & {
  clipUrl?: string
  durationSeconds?: number
}

/**
 * Media port — probing, clipping and frame extraction.
 * Implementations wrap ffmpeg, a cloud transcoder, or anything else; shotgraph never shells out.
 */
export interface MediaPort {
  probeSourceVideo: (url: string) => Promise<VideoProbeResult>
  clipSegments: (url: string, segments: MediaSegmentInput[]) => Promise<MediaSegmentOutput[]>
  extractDenseFrames: (url: string, frameCount: number) => Promise<string[]>
  extractFrameAtTimestamps: (url: string, timestampsMs: number[]) => Promise<string[]>
  /** Optional bound on concurrent portrait extractions (see `video-inspired`). */
  portraitExtractionConcurrency?: number
}

export type WorkflowStatus = 'draft' | 'running' | 'completed' | 'failed' | 'cancelled'

/** A persisted workflow record: the materialized graph payload plus lifecycle bookkeeping. */
export interface StoredWorkflow {
  id: string
  userId: string
  title: string
  description?: string
  status: WorkflowStatus
  payload: WorkflowCreatePayload
  /** Summary returned by the last `start` call, when the workflow has been started. */
  summary?: StartedWorkflowSummary
  createdAt: string
  updatedAt: string
  startedAt?: string
}

export interface WorkflowCreateResult {
  id: string
  title: string
}

export interface WorkflowListFilter {
  userId?: string
  status?: WorkflowStatus
}

/**
 * Workflow-store port — persistence for materialized workflow graphs.
 * The state machines only call `create`, `start` and `delete`; `get` / `list` complete the contract
 * so hosts can build pages and let QA / tooling read the graph back.
 */
export interface WorkflowStorePort {
  create: (userId: string, payload: WorkflowCreatePayload) => Promise<WorkflowCreateResult>
  start: (workflowId: string, userId: string) => Promise<StartedWorkflowSummary>
  delete: (workflowId: string, userId: string) => Promise<void>
  get: (workflowId: string) => Promise<StoredWorkflow | undefined>
  list: (filter?: WorkflowListFilter) => Promise<StoredWorkflow[]>
}

/** The four ports a {@link createShotgraphRunner} instance needs. */
export interface ShotgraphPorts {
  llm: LlmPort
  modelSelection: ModelSelectionPort
  media: MediaPort
  workflow: WorkflowStorePort
}
