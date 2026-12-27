/**
 * Character consistency pipeline: LLM response parsing → materialized character cards →
 * per-shot reference-image injection and @图片N token alignment.
 */
import { describe, expect, it } from 'vitest'

import { parsePlanResponse } from '../src/short-drama/parse'
import {
  buildStoryReferenceCast,
  resolveCharacterIdsFromNames,
} from '../src/short-drama/story-utils'
import { materializeAiShortStoryboard } from '../src/shared/materialize'
import { MAX_SHOT_CHARACTER_REFERENCES, MAX_VIDEO_REFERENCE_IMAGES } from '../src/short-drama/constants'
import type { WorkflowCharacter } from '../src/shared/base-types'

const CHARACTER_NAMES = ['林小满', '陈学长', '老板娘']

const LLM_PLAN_RESPONSE = JSON.stringify({
  title: '宿舍夜谈',
  summary: '三个角色在宿舍里的一次夜谈',
  characters: CHARACTER_NAMES,
  scene: '大学宿舍',
  beats: ['开场建立', '关系铺垫', '冲突推进', '结尾落点'],
  tone: '日常',
  finalPrompt: '统一风格与限制',
  shotPlan: [
    { stage: '开场建立', summary: '林小满推门进来', emotion: '平静', characterNames: ['林小满'] },
    { stage: '关系铺垫', summary: '林小满和陈学长对上视线', emotion: '好奇', characterNames: ['林小满', '陈学长'] },
    { stage: '冲突推进', summary: '空镜头，窗外的雨', emotion: '紧张', characterNames: [] },
    { stage: '结尾落点', summary: '老板娘敲门收水电费', emotion: '释然', characterNames: ['老板娘'] },
  ],
})

function buildParsedPlan() {
  return parsePlanResponse(
    LLM_PLAN_RESPONSE,
    { userId: 'user-1', story: '宿舍夜谈', targetDuration: 60 },
    4,
    15,
  )
}

function buildCharacters(cast: ReturnType<typeof buildStoryReferenceCast>): WorkflowCharacter[] {
  return cast.map((character, index) => ({
    id: character.id,
    name: character.name,
    summary: `角色${index + 1}外观描述`,
    status: 'draft' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }))
}

function buildGraph(characters: WorkflowCharacter[], parsed: ReturnType<typeof buildParsedPlan>) {
  return materializeAiShortStoryboard({
    project: {
      projectType: 'short_drama',
      workflowMode: 'ai_short',
      concept: '宿舍夜谈',
      targetDuration: 60,
      aspectRatio: '9:16',
    },
    beats: parsed.beats.map((beat, index) => ({
      id: `beat-${index + 1}`,
      type: 'custom' as const,
      title: beat,
      summary: beat,
      sortOrder: index,
    })),
    shots: parsed.shotPlan.map((shot, index) => ({
      id: `shot-${index + 1}`,
      title: shot.stage,
      beatType: 'custom' as const,
      duration: 15,
      scene: '大学宿舍',
      action: shot.summary,
      emotion: shot.emotion,
      promptDraft: shot.renderPrompt,
      characterIds: shot.characterIds ?? [],
      linkedNodeIds: [],
      status: 'ready' as const,
    })),
    characters,
  })
}

describe('resolveCharacterIdsFromNames', () => {
  it('精确命中时按名单顺序分配 ID', () => {
    expect(resolveCharacterIdsFromNames(['林小满', '陈学长'], CHARACTER_NAMES)).toEqual([
      'story-character-1',
      'story-character-2',
    ])
  })

  it('模型把角色名写简称时仍能命中', () => {
    expect(resolveCharacterIdsFromNames(['小满'], CHARACTER_NAMES)).toEqual(['story-character-1'])
  })

  it('重复名字去重', () => {
    expect(resolveCharacterIdsFromNames(['林小满', '林小满'], CHARACTER_NAMES)).toEqual([
      'story-character-1',
    ])
  })

  it('忽略不在名单里的名字', () => {
    expect(resolveCharacterIdsFromNames(['路人甲'], CHARACTER_NAMES)).toEqual([])
  })

  it('空输入返回空数组', () => {
    expect(resolveCharacterIdsFromNames([], CHARACTER_NAMES)).toEqual([])
  })

  it('非数组输入不抛错', () => {
    expect(resolveCharacterIdsFromNames(undefined, CHARACTER_NAMES)).toEqual([])
    expect(resolveCharacterIdsFromNames('林小满', CHARACTER_NAMES)).toEqual([])
  })
})

describe('parsePlanResponse 角色绑定', () => {
  const parsed = buildParsedPlan()

  it('产出 referenceCast', () => {
    expect(parsed.referenceCast).toEqual(buildStoryReferenceCast(CHARACTER_NAMES))
  })

  it('单角色镜头只绑一个角色', () => {
    expect(parsed.shotPlan[0]?.characterIds).toEqual(['story-character-1'])
  })

  it('双角色镜头绑两个角色', () => {
    expect(parsed.shotPlan[1]?.characterIds).toEqual(['story-character-1', 'story-character-2'])
  })

  it('空镜头不绑任何角色', () => {
    expect(parsed.shotPlan[2]?.characterIds).toEqual([])
  })

  it('第三个角色也能正确绑定', () => {
    expect(parsed.shotPlan[3]?.characterIds).toEqual(['story-character-3'])
  })
})

describe('materializeAiShortStoryboard 角色卡', () => {
  const parsed = buildParsedPlan()
  const graph = buildGraph(buildCharacters(parsed.referenceCast ?? []), parsed)
  const videoNodes = graph.nodes.filter((node) => node.type === 'video')
  const cardNodes = graph.nodes.filter((node) => node.id.startsWith('charcard-'))

  it('每个角色生成一个独立的三视图锚点节点', () => {
    expect(cardNodes.map((node) => node.id)).toEqual(['charcard-1', 'charcard-2', 'charcard-3'])
  })

  it('角色卡节点携带三视图提示词', () => {
    expect(cardNodes[0]?.config.prompt).toContain('正视图、侧视图和背视图')
  })

  it('参考图预算常量与 provider 上限一致', () => {
    expect(MAX_VIDEO_REFERENCE_IMAGES).toBe(3)
    expect(MAX_SHOT_CHARACTER_REFERENCES).toBe(2)
  })

  it('单角色镜头：主视觉走 image_url，image_urls 只装角色卡', () => {
    expect(videoNodes[0]?.config.image_url).toBe('{{ai-short-primary-image.output_url}}')
    expect(videoNodes[0]?.config.image_urls).toEqual(['{{charcard-1.output_url}}'])
  })

  it('双角色镜头注入两个角色卡', () => {
    expect(videoNodes[1]?.config.image_urls).toEqual([
      '{{charcard-1.output_url}}',
      '{{charcard-2.output_url}}',
    ])
  })

  it('空镜头没有任何参考图，仅保留主视觉 image_url', () => {
    expect(videoNodes[2]?.config.image_url).toBe('{{ai-short-primary-image.output_url}}')
    expect(videoNodes[2]?.config.image_urls).toBeUndefined()
  })

  it('未登场的角色卡不会注入给该镜头', () => {
    expect(videoNodes[2]?.config.image_urls?.some((url) => url.includes('charcard')) ?? false).toBe(false)
  })

  it('只给真实出场的镜头连角色卡边', () => {
    expect(graph.edges.some(
      (edge) => edge.sourceNodeId === 'charcard-1' && edge.targetNodeId === 'video-shot-1',
    )).toBe(true)
    expect(graph.edges.some(
      (edge) => edge.sourceNodeId.startsWith('charcard') && edge.targetNodeId === 'video-shot-3',
    )).toBe(false)
  })

  it('任何镜头的参考图都不超过 4 张（主视觉 + 3 张参考）', () => {
    expect(videoNodes.every((node) => (node.config.image_urls?.length ?? 0) <= 4)).toBe(true)
  })

  it('镜头 prompt 里带有角色外观描述', () => {
    expect(videoNodes[0]?.config.prompt).toContain('林小满')
  })

  it('镜头 prompt 的 @角色名 被确定性重写为 @图片N角色名（与 image_urls 同序）', () => {
    const prompt = videoNodes[0]?.config.prompt ?? ''
    // 主视觉走 image_url 单独槽位，不参与编号：单角色镜头角色卡即编号 1。
    expect(prompt).toContain('@图片1林小满')
  })

  it('@图片N 的 N 与 image_urls 下标严格对齐（主视觉单独走 image_url）', () => {
    // 双角色镜头：林小满=1、陈学长=2，与 image_urls[0]/[1] 一一对应。
    const prompt = videoNodes[1]?.config.prompt ?? ''
    expect(prompt).toContain('@图片1林小满')
    expect(prompt).toContain('@图片2陈学长')
    expect(videoNodes[1]?.config.image_urls).toEqual([
      '{{charcard-1.output_url}}',
      '{{charcard-2.output_url}}',
    ])
  })
})

describe('materializeAiShortStoryboard 无角色场景', () => {
  const graph = buildGraph([], {
    ...buildParsedPlan(),
    shotPlan: buildParsedPlan().shotPlan.map((shot) => ({ ...shot, characterIds: [] })),
  })

  it('没有角色时不生成角色卡节点', () => {
    expect(graph.nodes.filter((node) => node.id.startsWith('charcard-')).length).toBe(0)
  })

  it('没有角色时镜头仍保留主视觉 image_url，且无 image_urls', () => {
    const videoNode = graph.nodes.find((node) => node.type === 'video')
    expect(videoNode?.config.image_url).toBe('{{ai-short-primary-image.output_url}}')
    expect(videoNode?.config.image_urls).toBeUndefined()
  })
})
