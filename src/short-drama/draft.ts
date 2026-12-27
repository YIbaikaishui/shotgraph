import type {
  StoryboardProject,
  StoryboardShot,
  PreparedWorkflowDraft,
} from '../shared/workflow-types'
import { buildWorkflowTitle } from '../shared/storyboard-helpers'
import type { WorkflowCharacter } from '../shared/base-types'
import type {
  PrepareWorkflowDraftDependencies,
  ShortDramaCreateInput,
  ShortDramaCreateShotInput,
  StoryboardShotModelPlan,
  StoryboardVideoPlanResult,
} from './types'
import {
  assertPlanConsistency,
  buildBeats,
  buildReferenceCharacters,
  buildShotScene,
  normalizeAspectRatio,
  resolveEffectiveReferenceCast,
  resolveExpectedShotCount,
  resolveProjectTargetDuration,
  resolveShotCamera,
  resolveShotCharacterIds,
  resolveShotDurationSeconds,
  resolveEmotionFallback,
} from './helpers'

function buildStoryOutline(input: ShortDramaCreateInput): string {
  return [
    input.summary.trim(),
    input.referenceVideoUrl?.trim() ? '创作方式：参考视频分段改编' : '创作方式：主视觉图片驱动',
    input.tone?.trim() ? `整体气质：${input.tone.trim()}` : '',
  ].filter(Boolean).join('；')
}

export function buildWorkflowProject(
  input: ShortDramaCreateInput,
  preferredVideoModel: string | undefined,
  preparedShotPlan: ShortDramaCreateShotInput[],
): StoryboardProject {
  const isVideoInspired = input.creationIntent === 'new_story_with_characters'

  return {
    projectType: 'short_drama',
    workflowMode: isVideoInspired ? 'ai_short_video_inspired' : 'ai_short',
    concept: input.replaceIntent?.trim() || input.story.trim(),
    targetDuration: resolveProjectTargetDuration(input, preparedShotPlan),
    aspectRatio: normalizeAspectRatio(input.aspectRatio),
    storyOutline: buildStoryOutline(input),
    preferredVideoModel,
    preferredVideoResolution: input.preferredVideoResolution?.trim() || undefined,
    preferredImageModel: isVideoInspired ? input.selectedImageModel?.trim() || undefined : undefined,
    referenceImageUrls: input.referenceImageUrl ? [input.referenceImageUrl] : undefined,
    referenceVideoUrl: isVideoInspired ? undefined : input.referenceVideoUrl?.trim() || undefined,
    selectedWindowStartMs: isVideoInspired ? undefined : input.selectedWindowStartMs,
    selectedWindowDurationMs: isVideoInspired ? undefined : input.selectedWindowDurationMs,
    referenceAnalysis: input.referenceAnalysis,
    keepRules: input.keepRules?.map((item) => item.trim()).filter(Boolean),
    replaceIntent: input.replaceIntent?.trim() || undefined,
  }
}

export function buildWorkflowShots(
  input: ShortDramaCreateInput,
  preparedShotPlan: ShortDramaCreateShotInput[],
  shotModelPlan: StoryboardShotModelPlan[],
): StoryboardShot[] {
  const beats = buildBeats(preparedShotPlan, input.beats)
  return preparedShotPlan.map((shot, index) => ({
    id: `shot-${index + 1}`,
    title: shot.stage.trim() || beats[index]?.title || `阶段 ${index + 1}`,
    beatType: beats[index]?.type || 'custom',
    duration: resolveShotDurationSeconds(shot, input.shotDuration),
    scene: buildShotScene(input, input.scene?.trim() || '', shot.stage.trim() || beats[index]?.title || `阶段 ${index + 1}`),
    action: shot.summary.trim(),
    emotion: shot.emotion?.trim() || resolveEmotionFallback(index, preparedShotPlan.length),
    camera: resolveShotCamera(input, shot.stage.trim() || beats[index]?.title || `阶段 ${index + 1}`, index, preparedShotPlan.length),
    promptDraft: shot.renderPrompt.trim(),
    dialogue: shot.dialogue?.trim() || undefined,
    sourceSummary: shot.sourceSummary?.trim() || undefined,
    editInstruction: shot.editInstruction?.trim() || undefined,
    lockedIdentityPolicy: shot.lockedIdentityPolicy,
    outfitChangePolicy: shot.outfitChangePolicy,
    hairstyleChangePolicy: shot.hairstyleChangePolicy,
    preferredVideoModel: shotModelPlan[index]?.selectedModel.value,
    referenceSegment: shot.referenceSegment,
    characterIds: resolveShotCharacterIds(input.referenceCast, input.referenceAnalysis, shot, index),
    linkedNodeIds: [],
    status: 'ready',
  }))
}

export function buildWorkflowDraftFromPreparedPlan(
  input: ShortDramaCreateInput,
  preparedShotPlan: ShortDramaCreateShotInput[],
  modelPlan: Pick<StoryboardVideoPlanResult, 'selectedModel' | 'shotModelPlan'>,
): PreparedWorkflowDraft {
  const workflowCharacters: WorkflowCharacter[] = buildReferenceCharacters(input.referenceCast)
  const shots = buildWorkflowShots(input, preparedShotPlan, modelPlan.shotModelPlan)
  const beats = buildBeats(preparedShotPlan, input.beats)
  const project = buildWorkflowProject(input, modelPlan.selectedModel.value, preparedShotPlan)

  return {
    workflowDraft: {
      title: buildWorkflowTitle(input.title || input.replaceIntent || input.story, input.promptOptions),
      description: input.summary.trim(),
      project,
      beats,
      shots,
      characters: workflowCharacters,
    },
    startCommand: {
      mode: 'create_and_start',
    },
  }
}

export async function prepareWorkflowDraft(
  input: ShortDramaCreateInput,
  dependencies: PrepareWorkflowDraftDependencies,
): Promise<PreparedWorkflowDraft> {
  const effectiveInput: ShortDramaCreateInput = {
    ...input,
    referenceCast: resolveEffectiveReferenceCast(input),
  }
  const expectedShotCount = resolveExpectedShotCount(effectiveInput)
  assertPlanConsistency(effectiveInput, expectedShotCount)
  const preparedShotPlan = await dependencies.prepareShotPlan(effectiveInput)
  if (!Array.isArray(preparedShotPlan) || preparedShotPlan.length === 0) {
    throw new Error('prepareShotPlan 返回了空的镜头方案，无法构建工作流草稿')
  }
  if (preparedShotPlan.length !== expectedShotCount) {
    console.warn('[ShortDrama] preparedShotPlan 长度与预期不符', {
      expected: expectedShotCount,
      actual: preparedShotPlan.length,
    })
  }
  const modelPlan = await dependencies.selectStoryboardModels({
    userId: effectiveInput.userId,
    templateMode: effectiveInput.templateMode,
    aspectRatio: effectiveInput.aspectRatio?.trim(),
    duration: effectiveInput.shotDuration,
    resolution: effectiveInput.preferredVideoResolution?.trim() || undefined,
    imageUrls: effectiveInput.referenceImageUrl ? [effectiveInput.referenceImageUrl] : undefined,
    selectedModel: effectiveInput.selectedModel,
    forceTaskType: effectiveInput.referenceVideoUrl?.trim() ? 'VIDEO_TO_VIDEO' : 'IMAGE_TO_VIDEO',
    hasPrimaryImage: !effectiveInput.referenceVideoUrl?.trim(),
    sourceVideoUrl: effectiveInput.referenceVideoUrl?.trim() || undefined,
    shots: preparedShotPlan.map((shot) => ({
      stage: shot.stage.trim(),
      prompt: shot.renderPrompt.trim() || shot.summary.trim() || effectiveInput.story.trim(),
    })),
  })
  return buildWorkflowDraftFromPreparedPlan(effectiveInput, preparedShotPlan, modelPlan)
}