import { z } from 'zod'

/**
 * Zod schemas for the public shotgraph data contracts.
 * Use them to validate persisted workflow graphs, stored workflows, QA reports and plan results
 * at trust boundaries (API responses, queues, files).
 */

export const storyboardAspectRatioSchema = z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'])
export const storyboardProjectTypeSchema = z.enum(['mv', 'short_drama', 'promo', 'other'])
export const storyboardBeatTypeSchema = z.enum(['opening', 'build_up', 'climax', 'ending', 'custom'])

export const workflowCharacterSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  summary: z.string().optional(),
  appearance: z.string().optional(),
  outfit: z.string().optional(),
  hairstyle: z.string().optional(),
  props: z.string().optional(),
  style: z.string().optional(),
  notes: z.string().optional(),
  status: z.enum(['draft', 'designed', 'reference_image_created']),
  referenceImageNodeIds: z.looseObject({
    sheet: z.string(),
    portrait: z.string().optional(),
  }).nullable().optional(),
  portraitUrls: z.array(z.string()).optional(),
  libraryCharacterId: z.string().nullable().optional(),
  voiceProfileId: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const workflowNodeTypeSchema = z.enum(['image', 'video', 'audio', 'compose', 'text'])

export const workflowNodeConfigSchema = z.looseObject({
  prompt: z.string().optional(),
  model: z.string().optional(),
  inputNodeIds: z.array(z.string()).optional(),
  image_url: z.string().optional(),
  image_urls: z.array(z.string()).optional(),
  sourceVideoUrl: z.string().optional(),
  duration: z.number().optional(),
  resolution: z.string().optional(),
  providerFallbackPolicy: z.enum(['strict', 'allow-cheaper-fallback']).optional(),
  mode: z.enum(['text-to-video', 'image-to-video', 'image-reference', 'video-edit']).optional(),
  aspect_ratio: z.string().optional(),
  quality: z.enum(['low', 'standard', 'high']).optional(),
  compose_mode: z.enum(['concat']).optional(),
  character: z.string().optional(),
  audio_url: z.string().optional(),
  text_to_speech: z.boolean().optional(),
  script: z.string().optional(),
  tts_model: z.string().optional(),
  voice: z.string().optional(),
  speed: z.number().optional(),
  pitch: z.number().optional(),
  volume: z.number().optional(),
})

export const workflowNodeSchema = z.looseObject({
  id: z.string().min(1),
  type: workflowNodeTypeSchema,
  title: z.string().optional(),
  description: z.string().optional(),
  position: z.looseObject({ x: z.number(), y: z.number() }).optional(),
  config: workflowNodeConfigSchema,
})

export const workflowEdgeSchema = z.looseObject({
  id: z.string().min(1),
  sourceNodeId: z.string().min(1),
  targetNodeId: z.string().min(1),
  sourceHandle: z.string().optional(),
  targetHandle: z.string().optional(),
})

export const storyboardProjectSchema = z.looseObject({
  projectType: storyboardProjectTypeSchema,
  workflowMode: z.enum(['ai_short', 'ai_short_reference_fixed', 'ai_short_video_inspired']).optional(),
  concept: z.string(),
  targetDuration: z.number(),
  aspectRatio: storyboardAspectRatioSchema,
  storyOutline: z.string().optional(),
  preferredVideoModel: z.string().optional(),
  preferredVideoResolution: z.string().optional(),
  preferredImageModel: z.string().optional(),
  preferredAudioModel: z.string().optional(),
  primaryImageUrl: z.string().optional(),
  referenceImageUrls: z.array(z.string()).optional(),
  referenceVideoUrl: z.string().optional(),
  selectedWindowStartMs: z.number().optional(),
  selectedWindowDurationMs: z.number().optional(),
  referenceAnalysis: z.unknown().optional(),
  keepRules: z.array(z.string()).optional(),
  replaceIntent: z.string().optional(),
})

export const storyboardBeatSchema = z.looseObject({
  id: z.string().min(1),
  type: storyboardBeatTypeSchema,
  title: z.string(),
  summary: z.string(),
  sortOrder: z.number(),
})

export const referenceSegmentSchema = z.looseObject({
  sourceVideoUrl: z.string(),
  startMs: z.number(),
  endMs: z.number(),
  clipUrl: z.string().optional(),
  reason: z.string().optional(),
})

export const storyboardShotSchema = z.looseObject({
  id: z.string().min(1),
  title: z.string(),
  beatType: storyboardBeatTypeSchema,
  duration: z.number(),
  scene: z.string(),
  action: z.string(),
  emotion: z.string().optional(),
  camera: z.string().optional(),
  promptDraft: z.string(),
  dialogue: z.string().optional(),
  sourceSummary: z.string().optional(),
  editInstruction: z.string().optional(),
  lockedIdentityPolicy: z.literal('keep-face-and-identity').optional(),
  outfitChangePolicy: z.enum(['preserve', 'change-if-requested']).optional(),
  hairstyleChangePolicy: z.enum(['preserve', 'change-if-requested']).optional(),
  preferredVideoModel: z.string().optional(),
  referenceSegment: referenceSegmentSchema.optional(),
  characterIds: z.array(z.string()),
  linkedNodeIds: z.array(z.string()),
  status: z.enum(['draft', 'ready', 'generated']),
})

export const workflowCreatePayloadSchema = z.looseObject({
  title: z.string().min(1),
  description: z.string().optional(),
  nodes: z.array(workflowNodeSchema).min(1),
  edges: z.array(workflowEdgeSchema),
  characters: z.array(workflowCharacterSchema),
  project: storyboardProjectSchema,
  beats: z.array(storyboardBeatSchema),
  shots: z.array(storyboardShotSchema),
})

export const workflowStatusSchema = z.enum(['draft', 'running', 'completed', 'failed', 'cancelled'])

export const startedWorkflowSummarySchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  status: z.string().nullable(),
  runStatus: z.string().nullable().optional(),
})

export const storedWorkflowSchema = z.looseObject({
  id: z.string().min(1),
  userId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  status: workflowStatusSchema,
  payload: workflowCreatePayloadSchema,
  summary: startedWorkflowSummarySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().optional(),
})

export const qaRuleIdSchema = z.enum([
  'video-outputs',
  'execution-status',
  'shot-parameters',
  'character-references',
  'compose-graph',
])
export const qaSeveritySchema = z.enum(['error', 'warning'])

export const qaIssueSchema = z.looseObject({
  ruleId: qaRuleIdSchema,
  severity: qaSeveritySchema,
  nodeId: z.string().optional(),
  shotId: z.string().optional(),
  code: z.string(),
  message: z.string(),
  suggestion: z.string(),
})

export const qaRuleResultSchema = z.looseObject({
  ruleId: qaRuleIdSchema,
  title: z.string(),
  passed: z.boolean(),
  skipped: z.boolean(),
  errors: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  issues: z.array(qaIssueSchema),
})

export const qaReportStatsSchema = z.looseObject({
  nodes: z.number().int().nonnegative(),
  videoNodes: z.number().int().nonnegative(),
  imageNodes: z.number().int().nonnegative(),
  audioNodes: z.number().int().nonnegative(),
  composeNodes: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
})

export const qaReportSchema = z.looseObject({
  passed: z.boolean(),
  score: z.number().min(0).max(100),
  issues: z.array(qaIssueSchema),
  rules: z.array(qaRuleResultSchema),
  stats: qaReportStatsSchema,
})

export const modelOptionSchema = z.looseObject({
  value: z.string(),
  label: z.string(),
  cost: z.number(),
})

export const planShotSchema = z.looseObject({
  stage: z.string(),
  summary: z.string(),
  renderPrompt: z.string(),
  dialogue: z.string().optional(),
  emotion: z.string().optional(),
  durationSeconds: z.number().optional(),
  sourceSummary: z.string().optional(),
  editInstruction: z.string().optional(),
  lockedIdentityPolicy: z.literal('keep-face-and-identity').optional(),
  outfitChangePolicy: z.enum(['preserve', 'change-if-requested']).optional(),
  hairstyleChangePolicy: z.enum(['preserve', 'change-if-requested']).optional(),
  referenceSegment: referenceSegmentSchema.optional(),
  characterIds: z.array(z.string()).optional(),
})

/** Schema for `ShotgraphRunner.plan()` results across all three planning modes. */
export const shortDramaPlanResultSchema = z.looseObject({
  title: z.string(),
  summary: z.string(),
  characters: z.array(z.string()),
  scene: z.string().optional(),
  beats: z.array(z.string()),
  tone: z.string().optional(),
  finalPrompt: z.string(),
  shotDuration: z.number(),
  targetDuration: z.number(),
  shotPlan: z.array(planShotSchema),
  referenceCast: z.array(z.looseObject({ id: z.string(), name: z.string() })).optional(),
  referenceAnalysis: z.unknown().optional(),
  keepRules: z.array(z.string()).optional(),
  replaceIntent: z.string().optional(),
  selectedModel: modelOptionSchema,
  estimatedCost: z.number(),
  perShotEstimatedCost: z.number(),
  reason: z.string(),
  alternatives: z.array(modelOptionSchema),
  balance: z.number(),
  hasEnoughBalance: z.boolean(),
  shotModelPlan: z.array(z.looseObject({
    stage: z.string(),
    selectedModel: modelOptionSchema,
    estimatedCost: z.number(),
    reason: z.string(),
    strategy: z.enum(['default', 'hero', 'transition']),
  })),
})
