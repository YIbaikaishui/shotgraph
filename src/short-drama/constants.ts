export const SHORT_DRAMA_STAGE_POOL = [
  '开场建立',
  '关系铺垫',
  '冲突推进',
  '情绪抬升',
  '转折爆发',
  '结尾落点',
] as const

export const CHARACTER_SHOWCASE_STAGE_POOL_FOUR = [
  '亮相镜头',
  '行进展示',
  '标志动作',
  '定格收尾',
] as const

export const CHARACTER_SHOWCASE_STAGE_POOL_SIX = [
  '亮相镜头',
  '行进展示',
  '转身细节',
  '标志动作',
  '气场推进',
  '定格收尾',
] as const

/**
 * Reference-image budget for multimodal video models.
 *
 * Many providers accept at most 3 reference images per request (image slots 1..3), and the primary
 * frame (`config.image_url`) usually consumes one of those slots on the provider side. shotgraph
 * therefore budgets 3 URLs in `image_urls` and reserves one slot for scene / project references.
 */
export const MAX_VIDEO_REFERENCE_IMAGES = 3

/**
 * Maximum number of character cards bound to a single shot.
 * One slot is reserved for a scene / mood reference image; the rest goes to characters.
 */
export const MAX_SHOT_CHARACTER_REFERENCES = MAX_VIDEO_REFERENCE_IMAGES - 1

/**
 * Build the character turnaround (tri-view) prompt used for character card nodes.
 * The turnaround sheet is the anchor of character consistency: the front view locks the face,
 * the side view locks the silhouette, and the back view locks hair and wardrobe from behind.
 */
export function buildCharacterTriviewPrompt(characterDescription: string, style?: string): string {
  return [
    characterDescription.trim(),
    style?.trim() ? `风格：${style.trim()}。` : '',
    '一张图内包含正视图、侧视图和背视图。',
    '保持同一角色、同一服装、同一发型、同一体型比例。',
    '全身站姿，排版均匀，纯净白底。',
    '专业角色设定图，高质量，细节清晰。',
  ].filter(Boolean).join(' ')
}
