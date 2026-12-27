/**
 * Storyboard template DSL unit tests (local fixture): placeholder rendering, slot validation,
 * character references, duration derivation and edge cases.
 */
import { describe, expect, it } from 'vitest'

import { StoryboardTemplateError, instantiateTemplate } from './fixtures/storyboard-template-runtime'
import {
  STORYBOARD_TEMPLATE_MIN_SHOT_DURATION,
  type StoryboardTemplateDefinition,
} from './fixtures/storyboard-template'

function buildDefinition(
  overrides: Partial<StoryboardTemplateDefinition> = {},
): StoryboardTemplateDefinition {
  return {
    kind: 'storyboard',
    version: 1,
    targetDuration: 30,
    aspectRatio: '9:16',
    goal: '测试用模板',
    slots: [
      { key: 'topic', label: '题材', type: 'text', required: true, maxLength: 20 },
      {
        key: 'mood',
        label: '基调',
        type: 'select',
        required: false,
        defaultValue: '紧张',
        options: [
          { value: '紧张', label: '紧张' },
          { value: '温情', label: '温情' },
        ],
      },
    ],
    characterPresets: [
      { key: 'lead', name: '主角', summary: '{{slot.topic}} 的主角' },
    ],
    shots: [
      {
        stage: '开场',
        summary: '建立 {{slot.topic}} 的场景',
        renderPrompt: '电影感画面，{{slot.topic}}，基调 {{slot.mood}}',
        characterIds: [],
      },
      {
        stage: '冲突',
        summary: '主角入场',
        renderPrompt: '{{character.lead}} 特写，{{slot.topic}}',
        characterIds: ['lead'],
      },
    ],
    ...overrides,
  }
}

function expectTemplateError(fn: () => unknown, message: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(StoryboardTemplateError)
  expect((caught as Error).message).toBe(message)
}

describe('instantiateTemplate', () => {
  it('渲染槽位与角色占位符，并推导 beats 与 shotDuration', () => {
    const result = instantiateTemplate(buildDefinition(), { topic: '深夜便利店' })

    expect(result.targetDuration).toBe(30)
    expect(result.aspectRatio).toBe('9:16')
    expect(result.beats).toEqual(['开场', '冲突'])
    // ceil(30 / 2) = 15
    expect(result.shotDuration).toBe(15)
    expect(result.shots[0]?.durationSeconds).toBe(15)
    expect(result.shots[0]?.renderPrompt).toBe('电影感画面，深夜便利店，基调 紧张')
    expect(result.shots[0]?.summary).toBe('建立 深夜便利店 的场景')
  })

  it('角色占位符取角色预设的 name，槽位里的占位符一并展开', () => {
    const result = instantiateTemplate(buildDefinition(), { topic: '深夜便利店' })
    expect(result.shots[1]?.renderPrompt).toBe('主角 特写，深夜便利店')
    expect(result.characters[0]?.name).toBe('主角')
    expect(result.characters[0]?.summary).toBe('深夜便利店 的主角')
  })

  it('缺省槽位回落到 defaultValue', () => {
    const result = instantiateTemplate(buildDefinition(), { topic: '深夜便利店' })
    expect(result.shots[0]?.renderPrompt).toMatch(/基调 紧张/)
  })

  it('显式传入的槽位覆盖 defaultValue', () => {
    const result = instantiateTemplate(buildDefinition(), { topic: '深夜便利店', mood: '温情' })
    expect(result.shots[0]?.renderPrompt).toMatch(/基调 温情/)
  })

  it('必填槽位缺失时抛错并指名 label', () => {
    expectTemplateError(() => instantiateTemplate(buildDefinition(), {}), '请填写「题材」')
  })

  it('必填槽位只填空白等同于缺失', () => {
    expectTemplateError(
      () => instantiateTemplate(buildDefinition(), { topic: '   ' }),
      '请填写「题材」',
    )
  })

  it('超出 maxLength 时抛错', () => {
    expectTemplateError(
      () => instantiateTemplate(buildDefinition(), { topic: '一'.repeat(21) }),
      '「题材」最多 20 个字符',
    )
  })

  it('select 取值不在候选内时抛错', () => {
    expectTemplateError(
      () => instantiateTemplate(buildDefinition(), { topic: '深夜便利店', mood: '搞笑' }),
      '「基调」的取值不在可选范围内',
    )
  })

  it('传入模板没有的槽位时抛错', () => {
    expectTemplateError(
      () => instantiateTemplate(buildDefinition(), { topic: '深夜便利店', ghost: 'x' }),
      '模板不包含槽位「ghost」',
    )
  })

  it('kind 不是 storyboard 时拒绝', () => {
    const definition = { ...buildDefinition(), kind: 'workflow' } as unknown as StoryboardTemplateDefinition
    expect(() => instantiateTemplate(definition, { topic: '深夜便利店' })).toThrow(StoryboardTemplateError)
  })

  it('镜头数不足 2 时抛错', () => {
    const baseShots = buildDefinition().shots
    const definition = buildDefinition({ shots: [baseShots[0]!] })
    expectTemplateError(
      () => instantiateTemplate(definition, { topic: '深夜便利店' }),
      '模板镜头数必须在 2-12 之间',
    )
  })

  it('镜头数超过 12 时抛错', () => {
    const base = buildDefinition().shots[0]!
    const definition = buildDefinition({
      shots: Array.from({ length: 13 }, (_unused, index) => ({ ...base, stage: `第${index}镜` })),
    })
    expectTemplateError(
      () => instantiateTemplate(definition, { topic: '深夜便利店' }),
      '模板镜头数必须在 2-12 之间',
    )
  })

  it('引用不存在的角色时抛错', () => {
    const base = buildDefinition().shots
    const definition = buildDefinition({
      shots: [base[0]!, { ...base[1]!, characterIds: ['ghost'] }],
    })
    expectTemplateError(
      () => instantiateTemplate(definition, { topic: '深夜便利店' }),
      '模板引用了不存在的角色「ghost」',
    )
  })

  it('镜头没有可替换占位符时抛错', () => {
    const base = buildDefinition().shots
    const definition = buildDefinition({
      shots: [base[0]!, { ...base[1]!, renderPrompt: '固定文本，无占位符', characterIds: [] }],
    })
    expectTemplateError(
      () => instantiateTemplate(definition, { topic: '深夜便利店' }),
      '模板镜头「冲突」没有可替换的占位符',
    )
  })

  it('镜头自带 durationSeconds 时不被推导值覆盖', () => {
    const base = buildDefinition().shots
    const definition = buildDefinition({
      shots: [base[0]!, { ...base[1]!, durationSeconds: 6 }],
    })
    const result = instantiateTemplate(definition, { topic: '深夜便利店' })
    expect(result.shots[1]?.durationSeconds).toBe(6)
    expect(result.shots[0]?.durationSeconds).toBe(15)
  })

  it('推导出的单镜时长不低于下限', () => {
    const base = buildDefinition().shots[0]!
    const definition = buildDefinition({
      targetDuration: 10,
      shots: Array.from({ length: 12 }, (_unused, index) => ({ ...base, stage: `第${index}镜` })),
    })
    const result = instantiateTemplate(definition, { topic: '深夜便利店' })
    // ceil(10 / 12) = 1，被抬到下限
    expect(result.shotDuration).toBe(STORYBOARD_TEMPLATE_MIN_SHOT_DURATION)
  })

  it('characterIds 为空数组时保留空数组', () => {
    const result = instantiateTemplate(buildDefinition(), { topic: '深夜便利店' })
    expect(result.shots[0]?.characterIds).toEqual([])
  })
})
