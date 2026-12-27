import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import {
  buildReferenceFixedSegmentPrompts,
  buildReferenceFixedSegments,
  buildReferenceFixedWorkflowDraftFromPreparedParts,
  resolveReferenceFixedWindow,
} from '../reference-fixed/index'
import type {
  PrepareReferenceFixedInput,
  ReferenceFixedSegment,
} from '../reference-fixed/types'
import { materializeAiShortStoryboard } from '../shared/materialize'
import { normalizeError } from '../shared/llm-utils'
import type { StartedWorkflowSummary } from '../shared/base-types'
import type {
  WorkflowCreatePayload,
  MaterializedStoryboard,
  PreparedWorkflowDraft,
} from '../shared/workflow-types'
import type { ShotgraphPorts } from './types'
import { buildWorkflowCreatePayload, requireDefined } from './shared'

const ReferenceFixedGraphState = Annotation.Root({
  input: Annotation<PrepareReferenceFixedInput>(),
  sourceVideoMetadata: Annotation<{ durationMs: number; aspectRatio: string } | undefined>(),
  referenceWindow: Annotation<{ startMs: number; durationMs: number } | undefined>(),
  referenceSegments: Annotation<ReferenceFixedSegment[] | undefined>(),
  segmentPrompts: Annotation<string[] | undefined>(),
  clippedSegments: Annotation<ReferenceFixedSegment[] | undefined>(),
  workflowDraft: Annotation<PreparedWorkflowDraft | undefined>(),
  materialized: Annotation<MaterializedStoryboard | undefined>(),
  workflowPayload: Annotation<WorkflowCreatePayload | undefined>(),
  draftWorkflowId: Annotation<string | undefined>(),
  result: Annotation<StartedWorkflowSummary | undefined>(),
  startError: Annotation<Error | undefined>(),
})

export function buildReferenceFixedGraph(ports: ShotgraphPorts) {
  return new StateGraph(ReferenceFixedGraphState)
    .addNode('validateModel', async (state) => {
      await ports.modelSelection.validateReferenceFixedModel({
        modelId: state.input.selectedModel.trim(),
        preferredVideoResolution: state.input.preferredVideoResolution?.trim() || undefined,
      })
      return {}
    })
    .addNode('probeSourceVideo', async (state) => {
      const metadata = await ports.media.probeSourceVideo(state.input.referenceVideoUrl)
      return {
        sourceVideoMetadata: {
          durationMs: metadata.durationMs,
          aspectRatio: metadata.aspectRatio,
        },
      }
    })
    .addNode('resolveWindowAndSegments', (state) => {
      const metadata = requireDefined(
        state.sourceVideoMetadata,
        'SOURCE_VIDEO_METADATA_REQUIRED',
        '参考视频元数据缺失',
      )
      const referenceWindow = resolveReferenceFixedWindow(
        metadata.durationMs,
        state.input.selectedWindowStartMs,
        state.input.selectedWindowDurationMs,
      )
      return {
        referenceWindow,
        referenceSegments: buildReferenceFixedSegments(state.input.referenceVideoUrl, referenceWindow),
      }
    })
    .addNode('buildSegmentPrompts', async (state) => {
      const referenceSegments = requireDefined(
        state.referenceSegments,
        'REFERENCE_SEGMENTS_REQUIRED',
        '参考视频片段缺失',
      )
      const metadata = requireDefined(
        state.sourceVideoMetadata,
        'SOURCE_VIDEO_METADATA_REQUIRED',
        '参考视频元数据缺失',
      )
      return {
        segmentPrompts: await buildReferenceFixedSegmentPrompts(
          {
            story: state.input.story,
            aspectRatio: metadata.aspectRatio,
            segmentCount: referenceSegments.length,
            segments: referenceSegments.map((segment, index) => ({
              index,
              startMs: segment.startMs,
              endMs: segment.endMs,
              durationSeconds: segment.durationSeconds,
            })),
            promptOptions: state.input.promptOptions,
          },
          ports.llm.invokeStoryboardPlan,
        ),
      }
    })
    .addNode('clipSegments', async (state) => {
      const referenceSegments = requireDefined(
        state.referenceSegments,
        'REFERENCE_SEGMENTS_REQUIRED',
        '参考视频片段缺失',
      )
      const clipped = await ports.media.clipSegments(state.input.referenceVideoUrl, referenceSegments)
      return {
        clippedSegments: clipped.map((segment, index) => ({
          ...segment,
          durationSeconds:
            referenceSegments[index]?.durationSeconds
            ?? Math.max(1, Math.round((segment.endMs - segment.startMs) / 1000)),
        })),
      }
    })
    .addNode('buildDraft', (state) => {
      const sourceVideoMetadata = requireDefined(
        state.sourceVideoMetadata,
        'SOURCE_VIDEO_METADATA_REQUIRED',
        '参考视频元数据缺失',
      )
      const referenceWindow = requireDefined(
        state.referenceWindow,
        'REFERENCE_WINDOW_REQUIRED',
        '参考视频窗口缺失',
      )
      const clippedSegments = requireDefined(
        state.clippedSegments,
        'CLIPPED_SEGMENTS_REQUIRED',
        '参考视频裁片缺失',
      )
      const segmentPrompts = requireDefined(
        state.segmentPrompts,
        'SEGMENT_PROMPTS_REQUIRED',
        '参考视频提示词缺失',
      )
      return {
        workflowDraft: buildReferenceFixedWorkflowDraftFromPreparedParts({
          story: state.input.story,
          selectedModel: state.input.selectedModel.trim(),
          preferredVideoResolution: state.input.preferredVideoResolution?.trim() || undefined,
          referenceVideoUrl: state.input.referenceVideoUrl,
          aspectRatio: sourceVideoMetadata.aspectRatio,
          window: referenceWindow,
          prompts: segmentPrompts,
          segments: clippedSegments,
          promptOptions: state.input.promptOptions,
        }),
      }
    })
    .addNode('materializeWorkflow', (state) => {
      const workflowDraft = requireDefined(state.workflowDraft, 'WORKFLOW_DRAFT_REQUIRED', '参考视频草稿缺失')
      const materialized = materializeAiShortStoryboard(workflowDraft.workflowDraft)
      return {
        materialized,
        workflowPayload: buildWorkflowCreatePayload(workflowDraft, materialized),
      }
    })
    .addNode('createWorkflow', async (state) => {
      const workflowPayload = requireDefined(
        state.workflowPayload,
        'WORKFLOW_PAYLOAD_REQUIRED',
        '工作流持久化载荷缺失',
      )
      const created = await ports.workflow.create(state.input.userId, workflowPayload)
      return {
        draftWorkflowId: created.id,
      }
    })
    .addNode('startWorkflow', async (state) => {
      const draftWorkflowId = requireDefined(
        state.draftWorkflowId,
        'WORKFLOW_DRAFT_ID_REQUIRED',
        '工作流草稿 ID 缺失',
      )
      try {
        return {
          result: await ports.workflow.start(draftWorkflowId, state.input.userId),
        }
      } catch (error) {
        return {
          startError: normalizeError(error),
        }
      }
    })
    .addNode('cleanupDraft', async (state) => {
      if (state.draftWorkflowId) {
        try {
          await ports.workflow.delete(state.draftWorkflowId, state.input.userId)
        } catch {
          return {}
        }
      }
      return {}
    })
    .addEdge(START, 'validateModel')
    .addEdge('validateModel', 'probeSourceVideo')
    .addEdge('probeSourceVideo', 'resolveWindowAndSegments')
    .addEdge('resolveWindowAndSegments', 'buildSegmentPrompts')
    .addEdge('buildSegmentPrompts', 'clipSegments')
    .addEdge('clipSegments', 'buildDraft')
    .addEdge('buildDraft', 'materializeWorkflow')
    .addEdge('materializeWorkflow', 'createWorkflow')
    .addEdge('createWorkflow', 'startWorkflow')
    .addConditionalEdges(
      'startWorkflow',
      (state) => (state.startError ? 'cleanupDraft' : END),
    )
    .addEdge('cleanupDraft', END)
    .compile()
}