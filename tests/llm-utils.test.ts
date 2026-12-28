/**
 * `extractJsonObject` tolerance matrix: real model replies wrap JSON in prose, fences and
 * draft/correction pairs. Every input that already parsed before must keep parsing to the same
 * value; broken or truncated JSON must never be accepted.
 */
import { describe, expect, it } from 'vitest'

import { extractJsonObject } from '../src/index'

type Json = Record<string, unknown>

const PARSED_CASES: Array<{ name: string; input: string; expected: Json }> = [
  { name: 'plain json', input: '{"title":"t"}', expected: { title: 't' } },
  { name: 'fenced json', input: '```json\n{"title":"t"}\n```', expected: { title: 't' } },
  {
    name: 'leading prose with brace example',
    input: '格式示例：{ "title": "..." }\n结果：\n{"title":"t","shotPlan":[{"stage":"a"}]}',
    expected: { title: 't', shotPlan: [{ stage: 'a' }] },
  },
  {
    name: 'trailing prose with brace',
    input: '{"title":"t"}\n注意 {stage} 必填。',
    expected: { title: 't' },
  },
  {
    name: 'draft then corrected',
    input: '{"title":"draft"}\n修正后：\n{"title":"t","shotPlan":[{"stage":"a"}]}',
    expected: { title: 't', shotPlan: [{ stage: 'a' }] },
  },
  {
    name: 'empty object mentioned in prose',
    input: '{"title":"t"}\n空对象写作 {}。',
    expected: { title: 't' },
  },
  { name: 'brace inside string', input: '{"title":"a {b} c"}', expected: { title: 'a {b} c' } },
  {
    name: 'escaped quote + brace',
    input: '{"title":"he said \\"{\\" ok"}',
    expected: { title: 'he said "{" ok' },
  },
  {
    name: 'fenced then trailing prose',
    input: '```json\n{"title":"t"}\n```\n说明 {x}',
    expected: { title: 't' },
  },
  { name: 'json array only', input: '[{"title":"t"}]', expected: { title: 't' } },
  {
    name: 'single shotPlan object only',
    input: '{"shotPlan":[{"stage":"a"}]}',
    expected: { shotPlan: [{ stage: 'a' }] },
  },
]

describe('extractJsonObject — 12-form real-reply matrix', () => {
  for (const { name, input, expected } of PARSED_CASES) {
    it(`parses ${name}`, () => {
      expect(extractJsonObject(input)).toEqual(expected)
    })
  }

  it('throws on prose only', () => {
    expect(() => extractJsonObject('抱歉，我无法完成。')).toThrow('Model response did not contain a JSON object')
  })

  it('keeps the historical empty-object result for a bare {}', () => {
    expect(extractJsonObject('{}')).toEqual({})
  })

  it('prefers the last non-empty object over a trailing {} mention', () => {
    expect(extractJsonObject('{"title":"t"}\n空对象写作 {}。')).toEqual({ title: 't' })
  })

  it('keeps nested objects intact', () => {
    expect(extractJsonObject('{"a":{"b":{"c":1}}}')).toEqual({ a: { b: { c: 1 } } })
  })
})

describe('extractJsonObject — never accepts broken JSON', () => {
  it('throws on truncated JSON', () => {
    expect(() => extractJsonObject('{"title":"t"')).toThrow('Model response did not contain a JSON object')
    expect(() => extractJsonObject('{"title":"t", "shotPlan":[{"stage":"a"}')).toThrow(
      'Model response did not contain a JSON object',
    )
  })

  it('throws when braces are unbalanced even if the prefix looks like an object', () => {
    expect(() => extractJsonObject('{not json at all')).toThrow('Model response did not contain a JSON object')
  })

  it('skips invalid braces and keeps scanning for the real object', () => {
    expect(extractJsonObject('前缀 {not json}\n{"title":"t"}')).toEqual({ title: 't' })
  })

  it('skips an unclosed prose brace and still finds the following object', () => {
    expect(extractJsonObject('格式 { 示例\n{"title":"t"}')).toEqual({ title: 't' })
  })

  it('falls back to the full text when no fenced block holds valid JSON', () => {
    expect(extractJsonObject('```json\n{broken\n```\n{"title":"t"}')).toEqual({ title: 't' })
  })

  it('prefers the fenced block over example JSON in the surrounding prose', () => {
    const input = '示例：{"title":"example"}\n```json\n{"title":"t"}\n```'
    expect(extractJsonObject(input)).toEqual({ title: 't' })
  })

  it('treats non-object JSON as absent', () => {
    expect(() => extractJsonObject('[1,2,3]')).toThrow('Model response did not contain a JSON object')
    expect(() => extractJsonObject('"just a string"')).toThrow('Model response did not contain a JSON object')
  })
})
