/**
 * reference-tokens unit tests: ordering / de-duplication / truncation / longest-name-first /
 * unmatched passthrough / idempotency / edge cases.
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_REFERENCE_TOKEN_LIMIT,
  buildCharacterReferenceText,
  buildReferenceOrder,
  formatReferenceToken,
  getReferenceImageUrls,
  getReferencedImageUrls,
  rewritePromptRefs,
} from '../src/shared/reference-tokens'

describe('buildReferenceOrder', () => {
  it('顺序为 角色 → 项目参考，并按 1..N 编号', () => {
    const order = buildReferenceOrder({
      characters: [
        { id: 'c1', name: '林小满', url: 'https://cdn/a.png' },
        { id: 'c2', name: '陈学长', url: 'https://cdn/b.png' },
      ],
      projectUrls: ['https://cdn/proj.png'],
    })
    expect(order.map((entry) => entry.url)).toEqual([
      'https://cdn/a.png',
      'https://cdn/b.png',
      'https://cdn/proj.png',
    ])
    expect(order.map((entry) => entry.index)).toEqual([1, 2, 3])
    expect(order.map((entry) => entry.kind)).toEqual(['character', 'character', 'project'])
  })

  it('同一 URL 去重，不跳号', () => {
    const order = buildReferenceOrder({
      characters: [
        { id: 'c1', name: 'A', url: 'https://cdn/same.png' },
        { id: 'c2', name: 'B', url: 'https://cdn/same.png' },
      ],
      projectUrls: ['https://cdn/same.png'],
    })
    expect(order.length).toBe(1)
    expect(order[0]?.index).toBe(1)
  })

  it('空 URL 的角色被跳过', () => {
    const order = buildReferenceOrder({
      characters: [{ id: 'c1', name: 'A', url: '   ' }],
      projectUrls: ['https://cdn/proj.png'],
    })
    expect(order.map((entry) => entry.url)).toEqual(['https://cdn/proj.png'])
  })

  it('超过上限时按 角色优先 截断，项目参考先被丢弃', () => {
    const order = buildReferenceOrder({
      characters: [
        { id: 'c1', name: 'A', url: 'https://cdn/1.png' },
        { id: 'c2', name: 'B', url: 'https://cdn/2.png' },
        { id: 'c3', name: 'C', url: 'https://cdn/3.png' },
      ],
      projectUrls: ['https://cdn/p1.png', 'https://cdn/p2.png'],
    })
    expect(order.length).toBe(DEFAULT_REFERENCE_TOKEN_LIMIT)
    expect(order.map((entry) => entry.url)).toEqual([
      'https://cdn/1.png',
      'https://cdn/2.png',
      'https://cdn/3.png',
    ])
  })

  it('主视觉锚点占编号 1 且不计入参考图名额，角色与项目仍按 limit 截断', () => {
    const order = buildReferenceOrder({
      primaryUrl: 'https://cdn/primary.png',
      characters: [
        { id: 'c1', name: 'A', url: 'https://cdn/1.png' },
        { id: 'c2', name: 'B', url: 'https://cdn/2.png' },
        { id: 'c3', name: 'C', url: 'https://cdn/3.png' },
      ],
      projectUrls: ['https://cdn/p1.png'],
      limit: 3,
    })
    expect(order.map((entry) => entry.kind)).toEqual(['primary', 'character', 'character', 'character'])
    expect(order.map((entry) => entry.index)).toEqual([1, 2, 3, 4])
    expect(getReferenceImageUrls(order)).toEqual([
      'https://cdn/primary.png',
      'https://cdn/1.png',
      'https://cdn/2.png',
      'https://cdn/3.png',
    ])
    // 参与 @图片N 编号的是排除主视觉后的部分，供前端一致性校验使用。
    expect(getReferencedImageUrls(order)).toEqual([
      'https://cdn/1.png',
      'https://cdn/2.png',
      'https://cdn/3.png',
    ])
  })

  it('主视觉与角色 URL 重复时只保留主视觉，不重复编号', () => {
    const order = buildReferenceOrder({
      primaryUrl: 'https://cdn/same.png',
      characters: [{ id: 'c1', name: 'A', url: 'https://cdn/same.png' }],
    })
    expect(order.map((entry) => entry.kind)).toEqual(['primary'])
    expect(order[0]?.index).toBe(1)
  })
})

describe('rewritePromptRefs', () => {
  const order = buildReferenceOrder({
    characters: [
      { id: 'c1', name: '林小满', url: 'https://cdn/1.png' },
      { id: 'c2', name: '陈学长', url: 'https://cdn/2.png' },
    ],
    projectUrls: ['https://cdn/p.png'],
  })

  it('把 @角色名 重写为 @图片N角色名', () => {
    expect(rewritePromptRefs('镜头里有 @林小满 和 @陈学长。', order)).toBe(
      '镜头里有 @图片1林小满 和 @图片2陈学长。',
    )
  })

  it('未匹配的 @名字 原样保留', () => {
    expect(rewritePromptRefs('@路人甲 出现，@林小满 也在。', order)).toBe(
      '@路人甲 出现，@图片1林小满 也在。',
    )
  })

  it('最长名优先：@小明哥 不会被 @小明 吃掉', () => {
    const longFirst = buildReferenceOrder({
      characters: [
        { id: 's', name: '小明', url: 'https://cdn/s.png' },
        { id: 'l', name: '小明哥', url: 'https://cdn/l.png' },
      ],
    })
    expect(rewritePromptRefs('@小明哥 走来。', longFirst)).toBe('@图片2小明哥 走来。')
  })

  it('幂等：已含 token 的文本不会二次重写', () => {
    const once = rewritePromptRefs('@林小满 在看。', order)
    const twice = rewritePromptRefs(once, order)
    expect(once).toBe('@图片1林小满 在看。')
    expect(twice).toBe(once)
  })

  it('模板占位符等非角色引用不被误改', () => {
    expect(
      rewritePromptRefs('联系 {{CONTACT_CHANNEL}}，@林小满 出场。', order),
    ).toBe('联系 {{CONTACT_CHANNEL}}，@图片1林小满 出场。')
  })

  it('空 order 时原样返回', () => {
    expect(rewritePromptRefs('@林小满', [])).toBe('@林小满')
  })

  it('describe 回调为角色追加括号描述', () => {
    const result = rewritePromptRefs('@林小满', order, {
      describe: (entry) => (entry.kind === 'character' ? '长发' : undefined),
    })
    expect(result).toBe('@图片1林小满（长发）')
  })

  it('formatReferenceToken 输出 @图片N名字', () => {
    expect(formatReferenceToken(order[0]!)).toBe('@图片1林小满')
  })

  it('buildCharacterReferenceText：命中参考序列时加 @，未命中保持裸名', () => {
    expect(buildCharacterReferenceText('林小满', '长发', order)).toBe('@林小满（长发）')
    expect(buildCharacterReferenceText('路人甲', '群演', order)).toBe('路人甲（群演）')
    expect(buildCharacterReferenceText('林小满', undefined, order)).toBe('@林小满')
  })
})
