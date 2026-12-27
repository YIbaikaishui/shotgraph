import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import { planOriginalShortDrama } from '../short-drama'
import type {
  ShortDramaPlanDependencyResult,
  ShortDramaPlanInput,
  ShortDramaPlanResult,
  StoryboardVideoPlanResult,
} from '../short-drama/types'
import { planReferenceVideoEditShortDrama } from '../reference-video'
import { planVideoInspiredStory } from '../video-inspired'
import type { ShotgraphPorts } from './types'
import { buildStoryboardModelSelectionInput, requireDefined } from './shared'
import { resolveLlmPort } from '../ports/types'

type PlanningMode = 'original' | 'reference_video' | 'video_inspired'

const PlanGraphState = Annotation.Root({
  input: Annotation<ShortDramaPlanInput>(),
  planningMode: Annotation<PlanningMode | undefined>(),
  dependencyPlan: Annotation<ShortDramaPlanDependencyResult | undefined>(),
  modelPlan: Annotation<StoryboardVideoPlanResult | undefined>(),
  result: Annotation<ShortDramaPlanResult | undefined>(),
})

export function buildPlanGraph(ports: ShotgraphPorts) {
  const llm = resolveLlmPort(ports.llm)
  return new StateGraph(PlanGraphState)
    .addNode('resolvePlanningMode', (state) => ({
      planningMode: resolvePlanningMode(state.input),
    }))
    .addNode('planOriginalStory', async (state) => ({
      dependencyPlan: await planOriginalShortDrama(state.input, llm.invokeStoryboardPlan),
    }))
    .addNode('planReferenceVideo', async (state) => ({
      dependencyPlan: await planReferenceVideoEditShortDrama(state.input, {
        invokePlotParse: llm.invokePlotParse,
        probeSourceVideo: async (url) => {
          const metadata = await ports.media.probeSourceVideo(url)
          return {
            durationMs: metadata.durationMs,
            aspectRatio: metadata.aspectRatio,
          }
        },
        clipSegments: ports.media.clipSegments,
      }),
    }))
    .addNode('planVideoInspired', async (state) => ({
      dependencyPlan: await planVideoInspiredStory(state.input, {
        invokeStoryboardPlan: llm.invokeStoryboardPlan,
        probeSourceVideo: async (url) => {
          const metadata = await ports.media.probeSourceVideo(url)
          return {
            durationMs: metadata.durationMs,
            aspectRatio: metadata.aspectRatio,
          }
        },
        extractDenseFrames: ports.media.extractDenseFrames,
        extractFrameAtTimestamps: ports.media.extractFrameAtTimestamps,
        portraitExtractionConcurrency: ports.media.portraitExtractionConcurrency,
      }),
    }))
    .addNode('selectStoryboardModels', async (state) => {
      const dependencyPlan = requireDefined(state.dependencyPlan, 'PLAN_RESULT_REQUIRED', '短剧方案规划结果缺失')
      return {
        modelPlan: await ports.modelSelection.planStoryboardVideo(
          buildStoryboardModelSelectionInput(state.input, dependencyPlan.shotPlan, dependencyPlan.shotDuration),
        ),
      }
    })
    .addNode('finalizePlan', (state) => {
      const dependencyPlan = requireDefined(state.dependencyPlan, 'PLAN_RESULT_REQUIRED', '短剧方案规划结果缺失')
      const modelPlan = requireDefined(state.modelPlan, 'MODEL_PLAN_REQUIRED', '短剧选模结果缺失')

      return {
        result: {
          ...dependencyPlan,
          selectedModel: modelPlan.selectedModel,
          estimatedCost: modelPlan.estimatedCost,
          perShotEstimatedCost: modelPlan.perShotEstimatedCost,
          reason: modelPlan.reason,
          alternatives: modelPlan.alternatives,
          balance: modelPlan.balance,
          hasEnoughBalance: modelPlan.hasEnoughBalance,
          shotModelPlan: modelPlan.shotModelPlan,
        },
      }
    })
    .addEdge(START, 'resolvePlanningMode')
    .addConditionalEdges(
      'resolvePlanningMode',
      (state) => state.planningMode ?? 'planOriginalStory',
      {
        original: 'planOriginalStory',
        reference_video: 'planReferenceVideo',
        video_inspired: 'planVideoInspired',
      },
    )
    .addEdge('planOriginalStory', 'selectStoryboardModels')
    .addEdge('planReferenceVideo', 'selectStoryboardModels')
    .addEdge('planVideoInspired', 'selectStoryboardModels')
    .addEdge('selectStoryboardModels', 'finalizePlan')
    .addEdge('finalizePlan', END)
    .compile()
}

function resolvePlanningMode(input: ShortDramaPlanInput): PlanningMode {
  const hasVideo = Boolean(input.referenceVideoUrl?.trim())
  if (!hasVideo) return 'original'
  if (input.creationIntent === 'new_story_with_characters') return 'video_inspired'
  return 'reference_video'
}