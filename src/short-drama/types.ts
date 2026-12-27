import type { StoryboardAspectRatio } from '../shared/base-types'
import type { PromptOptions } from '../shared/prompt-options'

// 参考视频改变，保留角色生成新故事
export type ShortDramaCreationIntent = 'adapt_video' | 'new_story_with_characters'

export interface ShortDramaPlanInput {
  userId: string
  story: string
  targetDuration: 30 | 60
  aspectRatio?: StoryboardAspectRatio | string
  referenceImageUrl?: string
  referenceVideoUrl?: string
  selectedWindowStartMs?: number
  selectedWindowDurationMs?: number
  referenceCast?: ShortDramaReferenceCharacter[]
  referenceAnalysis?: ShortDramaReferenceAnalysis
  keepRules?: string[]
  replaceIntent?: string
  adjustment?: string
  characters?: string[]
  selectedModel?: string
  selectedImageModel?: string
  preferredVideoResolution?: string
  templateMode?: string
  creationIntent?: ShortDramaCreationIntent
  /** 用户长期创作偏好（由宿主注入的核心记忆上下文，如风格/节奏/约束） */
  userMemoryContext?: string
  /** Brand name, prompt locale and title prefix used by prompt builders. */
  promptOptions?: PromptOptions
}

export interface ShortDramaPlanDependencyResult {
  title: string
  summary: string
  characters: string[]
  scene?: string
  beats: string[]
  tone?: string
  finalPrompt: string
  shotDuration: number
  targetDuration: number
  shotPlan: ShortDramaCreateShotInput[]
  referenceCast?: ShortDramaReferenceCharacter[]
  referenceAnalysis?: ShortDramaReferenceAnalysis
  keepRules?: string[]
  replaceIntent?: string
}

export interface StoryboardSelectedModelOption {
  value: string
  label: string
  cost: number
}

export interface StoryboardShotModelPlan {
  stage: string
  selectedModel: StoryboardSelectedModelOption
  estimatedCost: number
  reason: string
  strategy: 'default' | 'hero' | 'transition'
}

export interface StoryboardVideoPlanResult {
  taskType: 'TEXT_TO_VIDEO' | 'IMAGE_TO_VIDEO' | 'VIDEO_TO_VIDEO'
  selectedModel: StoryboardSelectedModelOption
  estimatedCost: number
  perShotEstimatedCost: number
  reason: string
  alternatives: StoryboardSelectedModelOption[]
  balance: number
  hasEnoughBalance: boolean
  shotModelPlan: StoryboardShotModelPlan[]
}

export interface ShortDramaStoryboardModelSelectionInput {
  userId: string
  templateMode?: string
  aspectRatio?: string
  duration: number
  resolution?: string
  imageUrls?: string[]
  selectedModel?: string
  forceTaskType: 'IMAGE_TO_VIDEO' | 'VIDEO_TO_VIDEO'
  hasPrimaryImage: boolean
  sourceVideoUrl?: string
  shots: Array<{ stage: string; prompt: string }>
}

export interface ShortDramaPlanResult
  extends ShortDramaPlanDependencyResult,
    Pick<
      StoryboardVideoPlanResult,
      | 'selectedModel'
      | 'estimatedCost'
      | 'perShotEstimatedCost'
      | 'reason'
      | 'alternatives'
      | 'balance'
      | 'hasEnoughBalance'
      | 'shotModelPlan'
    > {}

export interface PlanShortDramaDependencies {
  planOriginalStory: (input: ShortDramaPlanInput) => Promise<ShortDramaPlanDependencyResult>
  planReferenceVideo: (input: ShortDramaPlanInput) => Promise<ShortDramaPlanDependencyResult>
  planVideoInspired: (input: ShortDramaPlanInput) => Promise<ShortDramaPlanDependencyResult>
  selectStoryboardModels: (input: ShortDramaStoryboardModelSelectionInput) => Promise<StoryboardVideoPlanResult>
}

export interface ShortDramaReferenceSegment {
  sourceVideoUrl: string
  startMs: number
  endMs: number
  clipUrl?: string
  reason?: string
}

export interface ShortDramaReferenceCharacter {
  id: string
  name: string
  summary?: string
  appearance?: string
  outfit?: string
  hairstyle?: string
  relation?: string
  personality?: string
  portraitUrls?: string[]
  bestFrameIndices?: number[]
  /** 角色固定音色档案 id，用于生成该角色台词配音。 */
  voiceProfileId?: string
}

export interface ShortDramaReferenceSegmentBrief {
  segmentIndex: number
  summary: string
  action: string
  emotion?: string
  camera?: string
  endingBeat?: string
  characterIds?: string[]
  editableSubject?: string
  editableScene?: string
  editableAction?: string
  keepElements?: string[]
  editGoal?: string
}

export interface ShortDramaReferenceAnalysis {
  originalVideoSummary?: string
  relationshipSummary?: string
  rhythmSummary?: string
  endingBeat?: string
  segmentBriefs?: ShortDramaReferenceSegmentBrief[]
}

export interface ShortDramaCreateShotInput {
  stage: string
  summary: string
  renderPrompt: string
  dialogue?: string
  emotion?: string
  durationSeconds?: number
  sourceSummary?: string
  editInstruction?: string
  lockedIdentityPolicy?: 'keep-face-and-identity'
  outfitChangePolicy?: 'preserve' | 'change-if-requested'
  hairstyleChangePolicy?: 'preserve' | 'change-if-requested'
  referenceSegment?: ShortDramaReferenceSegment
  characterIds?: string[]
}

export interface ShortDramaCreateInput {
  userId: string
  title?: string
  story: string
  summary: string
  scene?: string
  tone?: string
  /** Planned total duration. 30/60 for original stories; segment sums for reference-driven modes. */
  targetDuration: number
  shotDuration: number
  aspectRatio?: StoryboardAspectRatio | string
  referenceImageUrl?: string
  referenceVideoUrl?: string
  selectedWindowStartMs?: number
  selectedWindowDurationMs?: number
  selectedModel?: string
  selectedImageModel?: string
  preferredVideoResolution?: string
  beats: string[]
  shotPlan: ShortDramaCreateShotInput[]
  templateMode?: string
  referenceCast?: ShortDramaReferenceCharacter[]
  referenceAnalysis?: ShortDramaReferenceAnalysis
  keepRules?: string[]
  replaceIntent?: string
  adjustment?: string
  characters?: string[]
  creationIntent?: ShortDramaCreationIntent
  /** Brand name, prompt locale and title prefix used by prompt builders and title generation. */
  promptOptions?: PromptOptions
}

export interface PrepareWorkflowDraftDependencies {
  selectStoryboardModels: PlanShortDramaDependencies['selectStoryboardModels']
  prepareShotPlan: (input: ShortDramaCreateInput) => Promise<ShortDramaCreateShotInput[]>
}