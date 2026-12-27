import type { ReferenceFixedSegment } from '../reference-fixed/types'
import type {
  ShortDramaReferenceAnalysis,
  ShortDramaReferenceSegment,
} from '../short-drama/types'
import type { PromptOptions } from './prompt-options'
import type {
  StoryboardAspectRatio,
  StoryboardBeatType,
  StoryboardProjectType,
  WorkflowCharacter,
} from './base-types'

export interface StoryboardProject {
  projectType: StoryboardProjectType
  workflowMode?: 'ai_short' | 'ai_short_reference_fixed' | 'ai_short_video_inspired'
  concept: string
  targetDuration: number
  aspectRatio: StoryboardAspectRatio
  storyOutline?: string
  preferredVideoModel?: string
  preferredVideoResolution?: string
  preferredImageModel?: string
  /** 台词配音模型；留空时由 TTS 服务取默认模型。 */
  preferredAudioModel?: string
  primaryImageUrl?: string
  referenceImageUrls?: string[]
  referenceVideoUrl?: string
  selectedWindowStartMs?: number
  selectedWindowDurationMs?: number
  referenceAnalysis?: ShortDramaReferenceAnalysis
  keepRules?: string[]
  replaceIntent?: string
}

export interface StoryboardBeat {
  id: string
  type: StoryboardBeatType
  title: string
  summary: string
  sortOrder: number
}

export interface StoryboardShot {
  id: string
  title: string
  beatType: StoryboardBeatType
  duration: number
  scene: string
  action: string
  emotion?: string
  camera?: string
  promptDraft: string
  dialogue?: string
  sourceSummary?: string
  editInstruction?: string
  lockedIdentityPolicy?: 'keep-face-and-identity'
  outfitChangePolicy?: 'preserve' | 'change-if-requested'
  hairstyleChangePolicy?: 'preserve' | 'change-if-requested'
  preferredVideoModel?: string
  referenceSegment?: ShortDramaReferenceSegment
  characterIds: string[]
  linkedNodeIds: string[]
  status: 'draft' | 'ready' | 'generated'
}

export interface WorkflowNode {
  id: string
  type: 'image' | 'video' | 'audio' | 'compose' | 'text'
  title?: string
  description?: string
  position?: { x: number; y: number }
  config: {
    prompt?: string
    model?: string
    inputNodeIds?: string[]
    image_url?: string
    image_urls?: string[]
    sourceVideoUrl?: string
    duration?: number
    resolution?: string
    providerFallbackPolicy?: 'strict' | 'allow-cheaper-fallback'
    mode?: 'text-to-video' | 'image-to-video' | 'image-reference' | 'video-edit'
    aspect_ratio?: string
    quality?: 'low' | 'standard' | 'high'
    compose_mode?: 'concat'
    character?: string
    audio_url?: string
    text_to_speech?: boolean
    script?: string
    tts_model?: string
    voice?: string
    speed?: number
    pitch?: number
    volume?: number
  }
}

export interface WorkflowEdge {
  id: string
  sourceNodeId: string
  targetNodeId: string
  sourceHandle?: string
  targetHandle?: string
}

export interface PreparedWorkflowDraft {
  workflowDraft: {
    title: string
    description: string
    project: StoryboardProject
    beats: StoryboardBeat[]
    shots: StoryboardShot[]
    characters: WorkflowCharacter[]
  }
  startCommand: {
    mode: 'create_and_start'
  }
}

export interface MaterializeStoryboardInput {
  project: StoryboardProject
  beats: StoryboardBeat[]
  shots: StoryboardShot[]
  characters: WorkflowCharacter[]
}

export interface MaterializedStoryboard {
  beats: StoryboardBeat[]
  shots: StoryboardShot[]
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

export interface WorkflowCreatePayload {
  title: string
  description?: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  characters: WorkflowCharacter[]
  project: StoryboardProject
  beats: StoryboardBeat[]
  shots: StoryboardShot[]
}

export interface ReferenceFixedWindow {
  startMs: number
  durationMs: number
}

export interface ReferenceFixedPromptSegment {
  index: number
  startMs: number
  endMs: number
  durationSeconds: number
}

export interface BuildReferenceFixedWorkflowDraftInput {
  story: string
  selectedModel: string
  preferredVideoResolution?: string
  referenceVideoUrl: string
  aspectRatio: string
  window: ReferenceFixedWindow
  prompts: string[]
  segments: ReferenceFixedSegment[]
  promptOptions?: PromptOptions
}

export interface ReferenceFixedPromptPlannerInput {
  story: string
  aspectRatio: string
  segmentCount: number
  segments: ReferenceFixedPromptSegment[]
  promptOptions?: PromptOptions
}