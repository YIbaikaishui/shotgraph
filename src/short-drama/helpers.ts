import type { WorkflowCharacter } from '../shared/base-types'
import type { StoryboardBeat } from '../shared/workflow-types'
import {
  normalizeAspectRatio,
  resolveBeatType,
  resolveEmotionFallback,
} from '../shared/storyboard-helpers'
import { ShotgraphError, assertCondition } from '../shared/errors'
import type {
  ShortDramaCreateInput,
  ShortDramaCreateShotInput,
  ShortDramaReferenceCharacter,
} from './types'

export {
  normalizeAspectRatio,
  resolveEmotionFallback,
}

/**
 * 解析项目中期望的镜头数量
 * @param input 项目输入参数
 * @returns 期望的镜头数量
 */
export function resolveExpectedShotCount(input: Pick<ShortDramaCreateInput, 'referenceVideoUrl' | 'shotPlan' | 'targetDuration' | 'creationIntent'>): number {
  // 如果是新故事，返回方案中的镜头数量
  if (input.creationIntent === 'new_story_with_characters') {
    return input.shotPlan.length
  }

  if (input.referenceVideoUrl?.trim()) {
    return input.shotPlan.length
  }

  return input.targetDuration >= 60 ? 6 : 4
}

/**
 * 解析镜头时长
 * @param shot 镜头输入参数
 * @param fallbackDuration 回退时长
 * @returns 镜头时长
 */
export function resolveShotDurationSeconds(
  shot: Pick<ShortDramaCreateShotInput, 'durationSeconds' | 'referenceSegment'>,
  fallbackDuration: number,
): number {
  if (typeof shot.durationSeconds === 'number' && shot.durationSeconds > 0) {
    return Math.round(shot.durationSeconds)
  }

  if (
    typeof shot.referenceSegment?.startMs === 'number'
    && typeof shot.referenceSegment?.endMs === 'number'
    && shot.referenceSegment.endMs > shot.referenceSegment.startMs
  ) {
    return Math.max(1, Math.round((shot.referenceSegment.endMs - shot.referenceSegment.startMs) / 1000))
  }

  return fallbackDuration
}

export function resolveProjectTargetDuration(
  input: Pick<ShortDramaCreateInput, 'referenceVideoUrl' | 'targetDuration' | 'shotDuration'>,
  shots: Array<Pick<ShortDramaCreateShotInput, 'durationSeconds' | 'referenceSegment'>>,
): number {
  if (!input.referenceVideoUrl?.trim()) {
    return input.targetDuration
  }

  return shots.reduce((sum, shot) => sum + resolveShotDurationSeconds(shot, input.shotDuration), 0)
}

/**
 * 验证项目方案的一致性
 * @param input 项目输入参数
 * @param expectedShotCount 期望的镜头数量
 */
export function assertPlanConsistency(input: ShortDramaCreateInput, expectedShotCount: number): void {
  assertCondition(
    input.shotPlan.length === expectedShotCount,
    'INVALID_SHOT_COUNT',
    `当前方案必须确认 ${expectedShotCount} 段镜头，请重新整理方案后再生成`,
  )
  assertCondition(
    input.beats.length === expectedShotCount,
    'INVALID_BEAT_COUNT',
    `当前方案必须确认 ${expectedShotCount} 个剧情阶段，请重新整理方案后再生成`,
  )

  if (input.referenceVideoUrl?.trim()) {
    const hasInvalidDuration = input.shotPlan.some((shot) => resolveShotDurationSeconds(shot, input.shotDuration) < 1)
    assertCondition(
      !hasInvalidDuration,
      'INVALID_REFERENCE_DURATION',
      '参考视频改编方案存在非法片段时长，请重新整理方案后再生成',
    )
    return
  }

  const expectedShotDuration = Math.max(5, Math.ceil(input.targetDuration / expectedShotCount))
  assertCondition(
    input.shotDuration === expectedShotDuration,
    'INVALID_SHOT_DURATION',
    `${input.targetDuration} 秒短剧的单段时长必须为 ${expectedShotDuration} 秒，请重新整理方案后再生成`,
  )
}

/**
 * 构建项目剧情阶段
 * @param shotPlan 项目镜头计划
 * @param beats 项目剧情阶段
 * @returns 项目剧情阶段列表
 */
export function buildBeats(shotPlan: ShortDramaCreateShotInput[], beats: string[]): StoryboardBeat[] {
  return shotPlan.map((shot, index) => ({
    id: `beat-${index + 1}`,
    type: resolveBeatType(index, shotPlan.length),
    title: shot.stage.trim() || `阶段 ${index + 1}`,
    summary: beats[index]?.trim() || shot.summary.trim(),
    sortOrder: index,
  }))
}

/**
 * 判断是否为人物展示模板
 * @param templateMode 模板模式
 * @returns 是否为人物展示模板
 */
export function isCharacterShowcaseTemplate(templateMode?: string): boolean {
  return templateMode === 'character_showcase'
}

/**
 * 构建项目镜头场景
 * @param input 项目输入参数
 * @param scene 场景
 * @param stage 阶段
 * @returns 场景描述
 */
export function buildShotScene(input: ShortDramaCreateInput, scene: string, stage: string): string {
  const normalizedScene = scene || '主要场景'
  if (isCharacterShowcaseTemplate(input.templateMode)) {
    return `围绕「${normalizedScene}」完成 ${stage} 的主体展示`
  }

  return `围绕「${normalizedScene}」完成 ${stage} 的关键场景推进`
}

/**
 * 解析项目镜头相机角度
 * @param input 项目输入参数
 * @param stage 阶段
 * @param index 镜头索引
 * @param shotCount 镜头数量
 * @returns 相机角度
 */
export function resolveShotCamera(
  input: ShortDramaCreateInput,
  stage: string,
  index: number,
  shotCount: number,
): string {
  if (isCharacterShowcaseTemplate(input.templateMode)) {
    if (stage.includes('亮相')) {
      return '主体亮相定帧'
    }

    if (stage.includes('行进')) {
      return '稳定跟拍推进'
    }

    if (stage.includes('动作')) {
      return '动作重点捕捉'
    }

    if (stage.includes('定格') || stage.includes('收尾')) {
      return '记忆点定格特写'
    }

    if (stage.includes('细节')) {
      return '转身细节特写'
    }

    if (stage.includes('气场')) {
      return '压迫感推进'
    }
  }

  if (index === shotCount - 1) {
    return '停在记忆点特写'
  }

  return index % 2 === 0 ? '利落推进' : '轻微跟拍'
}

/**
 * 兜底补全角色名单。
 * 原创短剧（无参考视频）时 LLM 已在方案里抽出角色名，但不会带肖像图；
 * 这里把角色名收敛成最小的 referenceCast，让角色卡机制在所有链路上都能生效，
 * 否则 materialize 阶段拿不到任何角色，镜头 prompt 里连角色信息都没有。
 */
export function resolveEffectiveReferenceCast(
  input: Pick<ShortDramaCreateInput, 'referenceCast' | 'characters'>,
): ShortDramaReferenceCharacter[] | undefined {
  if (input.referenceCast?.length) {
    return input.referenceCast
  }

  const names = (input.characters ?? [])
    .map((name) => name.trim())
    .filter(Boolean)

  if (names.length === 0) {
    return undefined
  }

  return names.map((name, index) => ({
    id: `story-character-${index + 1}`,
    name,
  }))
}

/**
 * 构建参考人物列表
 * @param referenceCast 参考人物
 * @returns 参考人物列表
 */
export function buildReferenceCharacters(referenceCast?: ShortDramaReferenceCharacter[]): WorkflowCharacter[] {
  const now = new Date().toISOString()
  return (referenceCast ?? [])
    .map((character, index) => ({
      id: character.id?.trim() || `reference-character-${index + 1}`,
      name: character.name.trim(),
      summary: character.summary?.trim() || undefined,
      appearance: character.appearance?.trim() || undefined,
      outfit: character.outfit?.trim() || undefined,
      hairstyle: character.hairstyle?.trim() || undefined,
      voiceProfileId: character.voiceProfileId?.trim() || undefined,
      notes: character.relation?.trim() || undefined,
      portraitUrls: character.portraitUrls?.length ? character.portraitUrls : undefined,
      status: 'draft' as const,
      createdAt: now,
      updatedAt: now,
    }))
    .filter((character) => character.name.length > 0)
}

/**
 * 解析项目镜头人物ID
 * @param referenceCast 参考人物
 * @param referenceAnalysis 参考分析
 * @param shot 项目镜头
 * @param index 镜头索引
 * @returns 人物ID列表
 */
export function resolveShotCharacterIds(
  referenceCast: ShortDramaReferenceCharacter[] | undefined,
  referenceAnalysis: ShortDramaCreateInput['referenceAnalysis'],
  shot: ShortDramaCreateShotInput,
  index: number,
): string[] {
  const directIds = shot.characterIds?.map((id) => id.trim()).filter(Boolean) ?? []
  if (directIds.length > 0) {
    return [...new Set(directIds)]
  }

  if (Array.isArray(shot.characterIds) && shot.characterIds.length === 0) {
    return []
  }

  const segmentIds = referenceAnalysis?.segmentBriefs?.[index]?.characterIds
    ?.map((id) => id.trim())
    .filter(Boolean) ?? []
  if (segmentIds.length > 0) {
    return [...new Set(segmentIds)]
  }

  const firstReferenceCharacterId = referenceCast?.[0]?.id?.trim()
  return firstReferenceCharacterId ? [firstReferenceCharacterId] : []
}

export { ShotgraphError }