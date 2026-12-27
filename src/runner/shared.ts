import type { ShortDramaCreateShotInput, ShortDramaPlanInput } from '../short-drama/types'
import type { WorkflowCreatePayload, MaterializedStoryboard, PreparedWorkflowDraft } from '../shared/workflow-types'
import { ShotgraphError } from '../shared/errors'

export function buildWorkflowCreatePayload(
  workflowDraft: PreparedWorkflowDraft,
  materialized: MaterializedStoryboard,
): WorkflowCreatePayload {
  return {
    title: workflowDraft.workflowDraft.title,
    description: workflowDraft.workflowDraft.description,
    nodes: materialized.nodes,
    edges: materialized.edges,
    characters: workflowDraft.workflowDraft.characters,
    project: workflowDraft.workflowDraft.project,
    beats: materialized.beats,
    shots: materialized.shots,
  }
}

export function buildStoryboardModelSelectionInput(
  input: Pick<
    ShortDramaPlanInput,
    | 'userId'
    | 'templateMode'
    | 'aspectRatio'
    | 'preferredVideoResolution'
    | 'referenceImageUrl'
    | 'selectedModel'
    | 'referenceVideoUrl'
    | 'creationIntent'
  >,
  shotPlan: ShortDramaCreateShotInput[],
  duration: number,
) {
  const isVideoInspired = input.creationIntent === 'new_story_with_characters'
  const hasReferenceVideo = Boolean(input.referenceVideoUrl?.trim()) && !isVideoInspired

  return {
    userId: input.userId,
    templateMode: input.templateMode,
    aspectRatio: input.aspectRatio?.trim(),
    duration,
    resolution: input.preferredVideoResolution?.trim() || undefined,
    imageUrls: input.referenceImageUrl ? [input.referenceImageUrl] : undefined,
    selectedModel: input.selectedModel,
    forceTaskType: hasReferenceVideo ? 'VIDEO_TO_VIDEO' : 'IMAGE_TO_VIDEO',
    hasPrimaryImage: !hasReferenceVideo,
    sourceVideoUrl: hasReferenceVideo ? input.referenceVideoUrl!.trim() : undefined,
    shots: shotPlan.map((shot) => ({
      stage: shot.stage.trim(),
      prompt: shot.renderPrompt.trim() || shot.summary.trim() || '',
    })),
  } as const
}

export function requireDefined<T>(
  value: T | undefined,
  code: string,
  message: string,
): T {
  if (value === undefined) {
    throw new ShotgraphError(code, message)
  }

  return value
}