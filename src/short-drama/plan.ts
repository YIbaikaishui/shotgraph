import type {
  PlanShortDramaDependencies,
  ShortDramaPlanDependencyResult,
  ShortDramaPlanInput,
  StoryboardVideoPlanResult,
} from './types'

export async function planShortDrama(
  input: ShortDramaPlanInput,
  dependencies: PlanShortDramaDependencies,
): Promise<ShortDramaPlanDependencyResult & Pick<StoryboardVideoPlanResult, 'selectedModel' | 'estimatedCost' | 'perShotEstimatedCost' | 'reason' | 'alternatives' | 'balance' | 'hasEnoughBalance' | 'shotModelPlan'>> {
  const normalizedReferenceVideoUrl = input.referenceVideoUrl?.trim()
  const planResult = normalizedReferenceVideoUrl
    ? await dependencies.planReferenceVideo(input)
    : await dependencies.planOriginalStory(input)

  const storyboardModelPlan = await dependencies.selectStoryboardModels({
    userId: input.userId,
    templateMode: input.templateMode,
    aspectRatio: input.aspectRatio?.trim(),
    duration: planResult.shotDuration,
    resolution: input.preferredVideoResolution?.trim() || undefined,
    imageUrls: input.referenceImageUrl ? [input.referenceImageUrl] : undefined,
    selectedModel: input.selectedModel,
    forceTaskType: normalizedReferenceVideoUrl ? 'VIDEO_TO_VIDEO' : 'IMAGE_TO_VIDEO',
    hasPrimaryImage: !normalizedReferenceVideoUrl,
    sourceVideoUrl: normalizedReferenceVideoUrl || undefined,
    shots: planResult.shotPlan.map((shot) => ({
      stage: shot.stage,
      prompt: shot.renderPrompt,
    })),
  })

  return {
    ...planResult,
    selectedModel: storyboardModelPlan.selectedModel,
    estimatedCost: storyboardModelPlan.estimatedCost,
    perShotEstimatedCost: storyboardModelPlan.perShotEstimatedCost,
    reason: storyboardModelPlan.reason,
    alternatives: storyboardModelPlan.alternatives,
    balance: storyboardModelPlan.balance,
    hasEnoughBalance: storyboardModelPlan.hasEnoughBalance,
    shotModelPlan: storyboardModelPlan.shotModelPlan,
  }
}