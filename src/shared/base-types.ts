export type StoryboardProjectType = 'mv' | 'short_drama' | 'promo' | 'other'
export type StoryboardAspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4' | '21:9'
export type StoryboardBeatType = 'opening' | 'build_up' | 'climax' | 'ending' | 'custom'

export interface WorkflowCharacterReferenceImageNodeIds {
  sheet: string
  portrait?: string
}

export interface WorkflowCharacter {
  id: string
  name: string
  summary?: string
  appearance?: string
  outfit?: string
  hairstyle?: string
  props?: string
  style?: string
  notes?: string
  status: 'draft' | 'designed' | 'reference_image_created'
  referenceImageNodeIds?: WorkflowCharacterReferenceImageNodeIds | null
  portraitUrls?: string[]
  /** Source character-library profile ID; the remaining fields are a snapshot, not a live reference. */
  libraryCharacterId?: string | null
  /** Bound voice profile ID used as the TTS fallback for this character's dialogue. */
  voiceProfileId?: string | null
  createdAt: string
  updatedAt: string
}

export interface LlmMessageTextPart {
  type: 'text'
  text: string
}

export interface LlmMessageImagePart {
  type: 'image_url'
  image_url: {
    url: string
  }
}

/**
 * Native multimodal models accept a video URL directly in OpenAI-compatible chat payloads
 * as a `video_url` content part; `url` can be any public URL or provider file reference.
 */
export interface LlmMessageVideoPart {
  type: 'video_url'
  video_url: {
    url: string
  }
}

export type LlmMessageContent =
  | string
  | Array<LlmMessageTextPart | LlmMessageImagePart | LlmMessageVideoPart>

export interface LlmMessage {
  role: 'system' | 'user'
  content: LlmMessageContent
}

export interface StartedWorkflowSummary {
  id: string
  title: string
  status: string | null
  runStatus?: string | null
}
