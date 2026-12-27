import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import { buildWorkflowDraftFromPreparedPlan } from '../short-drama'
import {
  assertPlanConsistency,
  resolveExpectedShotCount,
  resolveShotDurationSeconds,
  ShotgraphError,
} from '../short-drama/helpers'
import type {
  ShortDramaCreateInput,
  ShortDramaCreateShotInput,
  StoryboardVideoPlanResult,
} from '../short-drama/types'
import { materializeAiShortStoryboard } from '../shared/materialize'
import { normalizeError } from '../shared/llm-utils'
import type {
  StartedWorkflowSummary,
} from '../shared/base-types'
import type {
  WorkflowCreatePayload,
  MaterializedStoryboard,
  PreparedWorkflowDraft,
} from '../shared/workflow-types'
import type { ShotgraphPorts } from './types'
import {
  buildStoryboardModelSelectionInput,
  buildWorkflowCreatePayload,
  requireDefined,
} from './shared'

const CreateGraphState = Annotation.Root({
  input: Annotation<ShortDramaCreateInput>(),
  preparedShotPlan: Annotation<ShortDramaCreateShotInput[] | undefined>(),
  modelPlan: Annotation<StoryboardVideoPlanResult | undefined>(),
  workflowDraft: Annotation<PreparedWorkflowDraft | undefined>(),
  materialized: Annotation<MaterializedStoryboard | undefined>(),
  workflowPayload: Annotation<WorkflowCreatePayload | undefined>(),
  draftWorkflowId: Annotation<string | undefined>(),
  result: Annotation<StartedWorkflowSummary | undefined>(),
  startError: Annotation<Error | undefined>(),
})

export function buildCreateGraph(ports: ShotgraphPorts) {
  return new StateGraph(CreateGraphState)
    .addNode('validatePlan', (state) => {
      assertPlanConsistency(state.input, resolveExpectedShotCount(state.input))
      return {}
    })
    .addNode('prepareShotPlan', async (state) => ({
      preparedShotPlan: await prepareCreateShotPlan(state.input, ports),
    }))
    .addNode('selectStoryboardModels', async (state) => {
      const preparedShotPlan = requireDefined(
        state.preparedShotPlan,
        'SHOT_PLAN_REQUIRED',
        '短剧镜头计划准备失败',
      )
      return {
        modelPlan: await ports.modelSelection.planStoryboardVideo(
          buildStoryboardModelSelectionInput(state.input, preparedShotPlan, state.input.shotDuration),
        ),
      }
    })
    .addNode('buildDraft', (state) => {
      const preparedShotPlan = requireDefined(
        state.preparedShotPlan,
        'SHOT_PLAN_REQUIRED',
        '短剧镜头计划准备失败',
      )
      const modelPlan = requireDefined(state.modelPlan, 'MODEL_PLAN_REQUIRED', '短剧选模结果缺失')
      return {
        workflowDraft: buildWorkflowDraftFromPreparedPlan(state.input, preparedShotPlan, {
          selectedModel: modelPlan.selectedModel,
          shotModelPlan: modelPlan.shotModelPlan,
        }),
      }
    })
    .addNode('materializeWorkflow', (state) => {
      const workflowDraft = requireDefined(state.workflowDraft, 'WORKFLOW_DRAFT_REQUIRED', '短剧草稿缺失')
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
    .addEdge(START, 'validatePlan')
    .addEdge('validatePlan', 'prepareShotPlan')
    .addEdge('prepareShotPlan', 'selectStoryboardModels')
    .addEdge('selectStoryboardModels', 'buildDraft')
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

async function prepareCreateShotPlan(
  input: ShortDramaCreateInput,
  ports: ShotgraphPorts,
): Promise<ShortDramaCreateShotInput[]> {
  if (!input.referenceVideoUrl?.trim()) {
    return input.shotPlan
  }

  input.shotPlan.forEach((shot, index) => {
    requireDefined(
      shot.referenceSegment,
      'REFERENCE_SEGMENT_REQUIRED',
      `参考视频改编第 ${index + 1} 段缺少参考片段，请重新整理方案后再生成`,
    )
    if (!shot.editInstruction?.trim()) {
      throw new ShotgraphError(
        'REFERENCE_EDIT_INSTRUCTION_REQUIRED',
        `参考视频改编第 ${index + 1} 段缺少改写指令，请重新整理方案后再生成`,
      )
    }
  })

  const baseSegments = input.shotPlan.map((shot) => requireDefined(
    shot.referenceSegment,
    'REFERENCE_SEGMENT_REQUIRED',
    '参考视频片段缺失',
  ))
  const needsClipSegments = baseSegments.some((segment) => !segment.clipUrl?.trim())
  const clippedSegments = needsClipSegments
    ? await ports.media.clipSegments(input.referenceVideoUrl, baseSegments)
    : baseSegments

  return input.shotPlan.map((shot, index) => ({
    ...shot,
    durationSeconds: shot.durationSeconds ?? resolveShotDurationSeconds(shot, input.shotDuration),
    referenceSegment: clippedSegments[index],
  }))
}