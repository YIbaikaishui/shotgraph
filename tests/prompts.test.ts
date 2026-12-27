/**
 * Bilingual prompt templates, configurable brand name, title generation and built-in agent roles.
 * Guarantees that no template leaks an old internal brand and that `en` / `zh` both stay complete.
 */
import { describe, expect, it } from 'vitest'

import {
  BUILTIN_SUB_AGENT_ROLES,
  BUILTIN_SUPERVISOR_ROLE,
  DEFAULT_BRAND_NAME,
  DEFAULT_PROMPT_LOCALE,
  DEFAULT_REFERENCE_FIXED_TITLE_PREFIX,
  DEFAULT_SHORT_DRAMA_TITLE_PREFIX,
  buildArtDesignerPrompt,
  buildArtDesignerPromptEn,
  buildBuiltinAgentRoles,
  buildCharacterExtractionMessages,
  buildEditorPrompt,
  buildEditorPromptEn,
  buildNewStoryMessages,
  buildPlotParserMessages,
  buildReferenceFixedSegmentPrompts,
  buildReferenceFixedWorkflowTitle,
  buildSoundDesignerPrompt,
  buildSoundDesignerPromptEn,
  buildStoryPlannerPrompt,
  buildStoryPlannerPromptEn,
  buildSubAgentRoles,
  buildSupervisorPrompt,
  buildSupervisorPromptEn,
  buildSupervisorRole,
  buildUserPrompt,
  buildWorkflowTitle,
  isEnglishPrompts,
  normalizeAspectRatio,
  planReferenceSegmentsForShotPlan,
  planReferenceSegmentsFromDuration,
  resolvePromptOptions,
  type LlmMessage,
} from '../src/index'
import { buildSystemPrompt } from '../src/short-drama/prompts'
import { buildRenderPrompt } from '../src/short-drama/render-prompt'
import { getAdjustmentInstruction } from '../src/short-drama/story-utils'
import { parsePlanResponse } from '../src/short-drama/parse'

// Built from parts so the retired internal brand never appears verbatim in the repository.
const OLD_BRAND = new RegExp(['v8', 'nova'].join(''), 'i')

describe('prompt options', () => {
  it('默认品牌 Shotgraph、默认中文，titlePrefix 跟随品牌可覆盖', () => {
    expect(DEFAULT_BRAND_NAME).toBe('Shotgraph')
    expect(DEFAULT_PROMPT_LOCALE).toBe('zh')
    expect(DEFAULT_SHORT_DRAMA_TITLE_PREFIX).toBe('Shotgraph - ')
    expect(DEFAULT_REFERENCE_FIXED_TITLE_PREFIX).toBe('Shotgraph - ')
    expect(resolvePromptOptions()).toEqual({ brandName: 'Shotgraph', locale: 'zh', titlePrefix: 'Shotgraph - ' })
    expect(resolvePromptOptions({ brandName: '  Acme Studio  ', locale: 'en' })).toEqual({
      brandName: 'Acme Studio',
      locale: 'en',
      titlePrefix: 'Acme Studio - ',
    })
    expect(resolvePromptOptions({ brandName: '  ' }).brandName).toBe('Shotgraph')
    expect(resolvePromptOptions({ brandName: 'Bad\nBrand' }).brandName).toBe('Shotgraph')
    expect(resolvePromptOptions({ locale: 'fr' as unknown as 'en' }).locale).toBe('zh')
    expect(resolvePromptOptions({ titlePrefix: '[SG] ' }).titlePrefix).toBe('[SG] ')
    expect(isEnglishPrompts({ locale: 'en' })).toBe(true)
    expect(isEnglishPrompts()).toBe(false)
  })
})

describe('short-drama prompts', () => {
  it('中文默认模板使用 Shotgraph 品牌并保留高质量结构', () => {
    const system = buildSystemPrompt({ userId: 'u', story: '宿舍夜谈', targetDuration: 60 }, 6, 10)
    const user = buildUserPrompt({ userId: 'u', story: '宿舍夜谈', targetDuration: 60 }, 6, 10)

    expect(system).toContain('你是 Shotgraph 的短剧导演策划助手。')
    expect(system).toContain('必须拆成 6 段连续镜头，每段大约 10 秒。')
    expect(system).toContain('characterNames')
    expect(system).toContain('"shotPlan"')
    expect(OLD_BRAND.test(system)).toBe(false)
    expect(user).toContain('故事内容：宿舍夜谈')
    expect(user).toContain('镜头段数：6 段')
    expect(user).toContain('单段时长：约 10 秒')
    expect(user).toContain('画幅：9:16')
  })

  it('中文自定义品牌与人物展示模板', () => {
    const input = {
      userId: 'u',
      story: '黑衣女特工在雨夜天台完成展示',
      targetDuration: 30 as const,
      templateMode: 'character_showcase',
      promptOptions: { brandName: 'Acme Studio' },
      adjustment: 'more_drama',
    }
    const system = buildSystemPrompt(input, 4, 8)
    const user = buildUserPrompt(input, 4, 8, '偏好冷色调与快节奏')

    expect(system).toContain('你是 Acme Studio 的人物 / 角色展示短片策划助手。')
    expect(system).toContain('必须拆成 4 段连续镜头，每段大约 8 秒。')
    expect(user).toContain('主体展示需求：黑衣女特工在雨夜天台完成展示')
    expect(user).toContain('本轮改写目标：让主体亮相更抓人，整体气场更强')
    expect(user).toContain('用户长期创作偏好（创作时必须遵守）：')
    expect(user).toContain('偏好冷色调与快节奏')
    expect(OLD_BRAND.test(system + user)).toBe(false)
  })

  it('英文短剧模板与英文人物展示模板', () => {
    const input = {
      userId: 'u',
      story: 'A reunion on a rainy night',
      targetDuration: 30 as const,
      promptOptions: { locale: 'en' as const, brandName: 'Acme Studio' },
      adjustment: 'faster',
    }
    const system = buildSystemPrompt(input, 4, 8)
    const user = buildUserPrompt(input, 4, 8, 'prefers cool tones')

    expect(system).toContain("You are Acme Studio's storyboard planning assistant for short dramas.")
    expect(system).toContain('Split the story into exactly 4 consecutive shots of about 8 seconds each.')
    expect(system).toContain('"characterNames"')
    expect(OLD_BRAND.test(system)).toBe(false)
    expect(user).toContain('Story: A reunion on a rainy night')
    expect(user).toContain('Target duration: 30 seconds')
    expect(user).toContain('Shot count: 4')
    expect(user).toContain('Duration per shot: about 8 seconds')
    expect(user).toContain('Revision goal for this round: cut the setup')
    expect(user).toContain('Long-term creative preferences from the user (must be respected):')
    expect(user).toContain('prefers cool tones')
    // English template is pure ASCII apart from user content.
    expect(/[\u4e00-\u9fff]/.test(system)).toBe(false)

    const showcase = buildUserPrompt({
      userId: 'u',
      story: 'A black-coated agent poses on a rooftop',
      targetDuration: 60,
      templateMode: 'character_showcase',
      promptOptions: { locale: 'en' },
      adjustment: 'twist_ending',
    }, 6, 10)
    expect(showcase).toContain('Subject showcase request: A black-coated agent poses on a rooftop')
    expect(showcase).toContain('Revision goal for this round: give the final shot a stronger memory point')
    expect(buildSystemPrompt({ userId: 'u', story: 'x', targetDuration: 60, templateMode: 'character_showcase', promptOptions: { locale: 'en', brandName: 'Acme' } }, 6, 10))
      .toContain("You are Acme's character showcase planner for short persona videos.")
  })

  it('renderPrompt 与 plan 输出随 locale 切换', () => {
    expect(buildRenderPrompt({ story: '雨夜', scene: '天台', stage: '开场', summary: '主角登场', emotion: '紧张', shotDuration: 8 }))
      .toContain('组织一个约 8 秒的连续短剧画面')
    const en = buildRenderPrompt({
      story: 'Rainy night',
      scene: 'rooftop',
      stage: 'Opening',
      summary: 'the lead walks in',
      emotion: 'tense',
      shotDuration: 8,
      promptOptions: { locale: 'en' },
      adjustment: 'stronger_characters',
    })
    expect(en).toContain('Build a ~8s continuous short-drama shot around "the lead walks in".')
    expect(en).toContain('Extra requirement: make the subject more recognisable')
    expect(en).toContain('no subtitles, stickers, watermarks, logos or extra text')
    const showcaseEn = buildRenderPrompt({
      story: 'Showcase',
      scene: 'rooftop',
      stage: 'Debut',
      summary: 'the agent steps out',
      emotion: 'cool',
      shotDuration: 5,
      templateMode: 'character_showcase',
      promptOptions: { locale: 'en' },
    })
    expect(showcaseEn).toContain('Build a ~5s character showcase shot around "the agent steps out".')

    expect(getAdjustmentInstruction('more_drama', 'en')).toContain('more striking')
    expect(getAdjustmentInstruction('twist_ending', 'en')).toContain('final shot')
    expect(getAdjustmentInstruction('unknown')).toBeNull()
    expect(getAdjustmentInstruction()).toBeNull()

    const plan = parsePlanResponse(
      JSON.stringify({
        title: 'Rainy Reunion',
        summary: 'Two old friends meet.',
        characters: ['Lin', 'Chen'],
        scene: 'rooftop',
        beats: ['b1', 'b2'],
        tone: 'tense',
        shotPlan: [
          { stage: 'Opening', summary: 'Lin waits in the rain.', emotion: 'tense', characterNames: ['Lin'] },
          { stage: 'Ending', summary: 'Chen arrives.', emotion: 'relief', characterNames: ['Lin', 'Chen'] },
        ],
      }),
      { userId: 'u', story: 'Rainy reunion', targetDuration: 30, promptOptions: { locale: 'en', brandName: 'Acme' } },
      2,
      15,
    )
    expect(plan.shotPlan[0]?.renderPrompt).toContain('Build a ~15s continuous short-drama shot around')
    expect(plan.finalPrompt).toContain('A 30-second short film in 9:16 framing.')
    expect(plan.shotPlan[1]?.characterIds).toEqual(['story-character-1', 'story-character-2'])
  })

  it('标题生成跟随品牌、本地化与自定义前缀', () => {
    expect(buildWorkflowTitle('宿舍夜谈')).toBe('Shotgraph - 宿舍夜谈')
    expect(buildWorkflowTitle('  ')).toBe('Shotgraph - 未命名主题')
    expect(buildWorkflowTitle('a very long story title that keeps going and going')).toBe('Shotgraph - a very long story title')
    expect(buildWorkflowTitle('宿舍夜谈', { brandName: 'Acme Studio' })).toBe('Acme Studio - 宿舍夜谈')
    expect(buildWorkflowTitle('宿舍夜谈', { titlePrefix: '[SG] ' })).toBe('[SG] 宿舍夜谈')
    expect(buildWorkflowTitle(undefined, { locale: 'en' })).toBe('Shotgraph - Untitled story')
    expect(buildReferenceFixedWorkflowTitle('雨夜重逢')).toBe('Shotgraph - 雨夜重逢')
    expect(buildReferenceFixedWorkflowTitle('  ', { locale: 'en', brandName: 'Acme' })).toBe('Acme - Untitled reference edit')
    expect(normalizeAspectRatio('16:9')).toBe('16:9')
    expect(normalizeAspectRatio('nope')).toBe('9:16')
  })
})

describe('plot-parser, character extraction and new-story prompts', () => {
  const window = { startMs: 0, durationMs: 12_000 }

  it('参考视频剧情解析：中文默认与英文模板都带品牌、精确窗口和 video_url 分片', () => {
    const zh = buildPlotParserMessages({
      videoUrl: 'mock://video/a',
      window,
      story: '把主角换成新人',
      replaceIntent: '替换主体',
      aspectRatio: '9:16',
    }, 'mock://video/a')
    const zhSystem = zh[0]?.content
    const zhUser = zh[1]?.content
    expect(typeof zhSystem === 'string' ? zhSystem : '').toContain('你是 Shotgraph 的参考视频剧情解析与视频编辑方案助手。')
    expect(OLD_BRAND.test(typeof zhSystem === 'string' ? zhSystem : '')).toBe(false)
    const zhText = Array.isArray(zhUser) ? zhUser.find((part) => part.type === 'text') : undefined
    expect(zhText && zhText.type === 'text' ? zhText.text : '').toContain('窗口 0ms 到 12000ms')
    expect(Array.isArray(zhUser) && zhUser.some((part) => part.type === 'video_url' && part.video_url.url === 'mock://video/a')).toBe(true)

    const en = buildPlotParserMessages({
      videoUrl: 'mock://video/a',
      window,
      story: 'swap the lead',
      replaceIntent: 'replace the subject',
      aspectRatio: '9:16',
      promptOptions: { locale: 'en', brandName: 'Acme Studio' },
    }, 'mock://video/a')
    expect(en[0]?.content).toContain("You are Acme Studio's reference-video plot analysis and video-edit planning assistant.")
    expect(en[0]?.content).toContain('from 0ms to 12000ms')
    const enUser = en[1]?.content
    const enText = Array.isArray(enUser) ? enUser.find((part) => part.type === 'text') : undefined
    const enTextValue = enText && enText.type === 'text' ? enText.text : ''
    expect(enTextValue).toContain('inside the window from 0ms to 12000ms')
    expect(enTextValue).toContain('Replacement goal: replace the subject')
    expect(enTextValue).toContain('"renderPrompt"')
    expect(/[\u4e00-\u9fff]/.test(String(en[0]?.content))).toBe(false)
  })

  it('角色抽取与角色清单：中文默认与英文模板', () => {
    const frames = ['data:image/svg+xml,1', 'data:image/svg+xml,2', 'data:image/svg+xml,3']
    const zh = buildCharacterExtractionMessages(frames)
    expect(zh[0]?.content).toContain('你是 Shotgraph 的视频角色分离助手。')
    expect(Array.isArray(zh[1]?.content) && zh[1]?.content.filter((part) => part.type === 'image_url')).toHaveLength(3)

    const en = buildCharacterExtractionMessages(frames, { locale: 'en', brandName: 'Acme Studio' })
    expect(en[0]?.content).toContain("You are Acme Studio's video character extraction assistant.")
    const enUser = en[1]?.content
    const enText = Array.isArray(enUser) ? enUser.find((part) => part.type === 'text') : undefined
    expect(enText && enText.type === 'text' ? enText.text : '').toContain('Below are 3 frames sampled evenly from one video.')
    expect(enText && enText.type === 'text' ? enText.text : '').toContain('bestFrameIndices')
    expect(/[\u4e00-\u9fff]/.test(String(en[0]?.content))).toBe(false)

    const characters = [{ id: 'character-1', name: '林小满', appearance: '黑色长发', outfit: '米色风衣' }]
    const zhStory = buildNewStoryMessages({ userId: 'u', story: '新故事', targetDuration: 60, promptOptions: { locale: 'zh' } }, characters, '夜晚校园')
    expect(zhStory[0]?.content).toContain('你是 Shotgraph 的短剧创作助手。')
    expect(typeof zhStory[1]?.content === 'string' ? zhStory[1]?.content : '').toContain('原始世界观：夜晚校园')

    const enStory = buildNewStoryMessages({ userId: 'u', story: 'A new story', targetDuration: 60, promptOptions: { locale: 'en', brandName: 'Acme Studio' } }, characters, 'night campus')
    expect(enStory[0]?.content).toContain("You are Acme Studio's short-drama writing assistant.")
    const enStoryUser = typeof enStory[1]?.content === 'string' ? enStory[1]?.content : ''
    expect(enStoryUser).toContain('User request: A new story')
    expect(enStoryUser).toContain('- character-1: 林小满')
    expect(enStoryUser).toContain('Source world context: night campus')
    expect(/[\u4e00-\u9fff]/.test(String(enStory[0]?.content))).toBe(false)
  })

  it('参考成片分段提示词：品牌注入、英文模板与失败回退', async () => {
    const input = {
      story: '雨夜重逢',
      aspectRatio: '9:16',
      segmentCount: 2,
      segments: [
        { index: 0, startMs: 0, endMs: 5000, durationSeconds: 5 },
        { index: 1, startMs: 5000, endMs: 8000, durationSeconds: 3 },
      ],
      promptOptions: { brandName: 'Acme Studio' },
    }
    const captured: LlmMessage[][] = []
    const prompts = await buildReferenceFixedSegmentPrompts(input, async (messages) => {
      captured.push(messages)
      return JSON.stringify({ prompts: ['第一段改写', '第二段改写'] })
    })
    expect(prompts).toEqual(['第一段改写', '第二段改写'])
    expect(captured[0]?.[0]?.content).toContain('你是 Acme Studio 的参考成片改编提示词助手。')
    expect(captured[0]?.[1]?.content).toContain('改写要求：雨夜重逢')
    expect(OLD_BRAND.test(String(captured[0]?.[0]?.content))).toBe(false)

    const enPrompts = await buildReferenceFixedSegmentPrompts(
      { ...input, promptOptions: { locale: 'en', brandName: 'Acme Studio' } },
      async (messages) => {
        expect(messages[0]?.content).toContain("You are Acme Studio's prompt planner for reference-fixed edits.")
        expect(messages[1]?.content).toContain('Segment count: 2')
        return JSON.stringify({ prompts: ['first rewrite', 'second rewrite'] })
      },
    )
    expect(enPrompts).toEqual(['first rewrite', 'second rewrite'])

    const fallback = await buildReferenceFixedSegmentPrompts(input, async () => {
      throw new Error('llm down')
    })
    expect(fallback).toHaveLength(2)
    expect(fallback[0]).toContain('保留原片对应时间段的镜头运动、节奏和停顿感')
    expect(fallback[0]).toContain('雨夜重逢')
    expect(fallback[1]).toContain('第 2 段')

    const wrongCount = await buildReferenceFixedSegmentPrompts(input, async () => JSON.stringify({ prompts: ['only one'] }))
    expect(wrongCount).toHaveLength(2)
    expect(wrongCount[1]).toContain('第 2 段')
  })
})

describe('built-in multi-agent roles', () => {
  it('默认角色为中文并注入 Shotgraph 品牌', () => {
    expect(BUILTIN_SUPERVISOR_ROLE.roleKey).toBe('supervisor')
    expect(BUILTIN_SUPERVISOR_ROLE.name).toBe('主理人')
    expect(BUILTIN_SUPERVISOR_ROLE.systemPromptTemplate).toContain('你是 Shotgraph 的导演式主理人')
    expect(BUILTIN_SUPERVISOR_ROLE.allowedTools).toContain('ask_human')
    expect(BUILTIN_SUB_AGENT_ROLES.map((role) => role.roleKey)).toEqual([
      'story_planner',
      'art_designer',
      'sound_designer',
      'editor',
    ])
    expect(BUILTIN_SUB_AGENT_ROLES.map((role) => role.name)).toEqual(['编剧', '美术', '音效师', '后期'])

    const editor = BUILTIN_SUB_AGENT_ROLES.find((role) => role.roleKey === 'editor')!
    const prompt = editor.systemPromptTemplate
    expect(prompt).toContain('你是 Shotgraph 的后期')
    expect(prompt).toContain('1. 每个参与成片的 video 节点都有可访问的 output')
    expect(prompt).toContain('2. 任务状态全部为成功')
    expect(prompt).toContain('3. 节点参数达标')
    expect(prompt).toContain('4. 若涉及固定角色')
    expect(prompt).toContain('5. 需要成片时')
    expect(prompt).toContain('verifyStoryboardWorkflow')
    expect(editor.allowedTools).toEqual(expect.arrayContaining(['generate_video', 'compose_video', 'update_workflow']))
  })

  it('英文模板与自定义品牌生成完整角色阵容', () => {
    const roles = buildBuiltinAgentRoles({ locale: 'en', brandName: 'Acme Studio' })

    expect(roles.supervisor.roleKey).toBe('supervisor')
    expect(roles.supervisor.name).toBe('Supervisor')
    expect(roles.supervisor.systemPromptTemplate).toContain("You are Acme Studio's director-style supervisor")
    expect(roles.supervisor.allowedTools).toEqual(BUILTIN_SUPERVISOR_ROLE.allowedTools)
    expect(roles.subAgents.map((role) => role.roleKey)).toEqual(BUILTIN_SUB_AGENT_ROLES.map((role) => role.roleKey))
    expect(roles.subAgents.map((role) => role.name)).toEqual(['Story Planner', 'Art Designer', 'Sound Designer', 'Editor'])
    expect(roles.subAgents[0]?.systemPromptTemplate).toContain("You are Acme Studio's writer")
    expect(roles.subAgents[1]?.systemPromptTemplate).toContain("You are Acme Studio's art designer")
    expect(roles.subAgents[2]?.systemPromptTemplate).toContain("You are Acme Studio's sound designer")
    const editorPrompt = roles.subAgents[3]?.systemPromptTemplate ?? ''
    expect(editorPrompt).toContain("You are Acme Studio's post-production editor")
    expect(editorPrompt).toContain('1. Every video node that enters the final cut has an accessible output')
    expect(editorPrompt).toContain('5. When a final cut is required')
    expect(editorPrompt).toContain('verifyStoryboardWorkflow')
    expect(/[\u4e00-\u9fff]/.test(roles.supervisor.systemPromptTemplate)).toBe(false)
    expect(/[\u4e00-\u9fff]/.test(roles.subAgents[0]!.systemPromptTemplate)).toBe(false)
    expect(roles.subAgents[3]?.allowedTools).toEqual(
      BUILTIN_SUB_AGENT_ROLES.find((role) => role.roleKey === 'editor')?.allowedTools,
    )
  })

  it('单角色构建函数可独立调用并支持英文', () => {
    expect(buildSupervisorRole().name).toBe('主理人')
    expect(buildSupervisorRole({ brandName: 'Acme' }).systemPromptTemplate).toContain('你是 Acme 的导演式主理人')
    expect(buildSubAgentRoles().map((role) => role.roleKey)).toEqual(['story_planner', 'art_designer', 'sound_designer', 'editor'])
    expect(buildSubAgentRoles({ locale: 'en' }).map((role) => role.name)).toEqual(['Story Planner', 'Art Designer', 'Sound Designer', 'Editor'])

    const zhPrompts = [
      buildSupervisorPrompt('BrandX'),
      buildStoryPlannerPrompt('BrandX'),
      buildArtDesignerPrompt('BrandX'),
      buildSoundDesignerPrompt('BrandX'),
      buildEditorPrompt('BrandX'),
    ]
    const enPrompts = [
      buildSupervisorPromptEn('BrandX'),
      buildStoryPlannerPromptEn('BrandX'),
      buildArtDesignerPromptEn('BrandX'),
      buildSoundDesignerPromptEn('BrandX'),
      buildEditorPromptEn('BrandX'),
    ]
    for (const prompt of [...zhPrompts, ...enPrompts]) {
      expect(prompt).toContain('BrandX')
      expect(OLD_BRAND.test(prompt)).toBe(false)
    }
    // The editor prompt intentionally mentions the literal `@图片N` token syntax.
    expect(enPrompts.slice(0, 4).every((prompt) => !/[\u4e00-\u9fff]/.test(prompt))).toBe(true)
    expect(/[\u4e00-\u9fff]/.test(enPrompts[4]!.replace(/@图片N/g, '@imageN'))).toBe(false)
  })

  it('所有 prompt 构建器都不再出现旧内部品牌名', () => {
    const inputZh = { userId: 'u', story: '故事', targetDuration: 60 as const }
    const inputEn = { ...inputZh, promptOptions: { locale: 'en' as const } }
    const plotInput = { videoUrl: 'mock://video/a', window: { startMs: 0, durationMs: 5000 }, story: 'x', replaceIntent: 'y' }
    const allText = [
      buildSystemPrompt(inputZh, 4, 8),
      buildUserPrompt(inputZh, 4, 8),
      buildSystemPrompt(inputEn, 4, 8),
      buildUserPrompt(inputEn, 4, 8),
      buildRenderPrompt({ story: 's', stage: 'st', summary: 'su', shotDuration: 5 }),
      buildRenderPrompt({ story: 's', stage: 'st', summary: 'su', shotDuration: 5, promptOptions: { locale: 'en' } }),
      JSON.stringify(buildPlotParserMessages(plotInput, 'mock://video/a')),
      JSON.stringify(buildPlotParserMessages({ ...plotInput, promptOptions: { locale: 'en' } }, 'mock://video/a')),
      JSON.stringify(buildCharacterExtractionMessages(['data:image/svg+xml,1'])),
      JSON.stringify(buildCharacterExtractionMessages(['data:image/svg+xml,1'], { locale: 'en' })),
      JSON.stringify(buildNewStoryMessages(inputZh, [{ id: 'character-1', name: 'A' }], 'ctx')),
      JSON.stringify(buildNewStoryMessages(inputEn, [{ id: 'character-1', name: 'A' }], 'ctx')),
      BUILTIN_SUPERVISOR_ROLE.systemPromptTemplate,
      ...BUILTIN_SUB_AGENT_ROLES.map((role) => role.systemPromptTemplate),
      ...buildBuiltinAgentRoles({ locale: 'en' }).subAgents.map((role) => role.systemPromptTemplate),
      buildSupervisorPrompt('Shotgraph'),
      buildEditorPrompt('Shotgraph'),
    ]
    for (const text of allText) {
      expect(OLD_BRAND.test(text)).toBe(false)
    }
  })
})

describe('reference segment planning helpers', () => {
  it('planReferenceSegmentsFromDuration 按 5 秒上限切分并从 0 连续覆盖', () => {
    const segments = planReferenceSegmentsFromDuration(' mock://video/a ', 12_000)
    expect(segments.map((segment) => `${segment.startMs}-${segment.endMs}`)).toEqual(['0-5000', '5000-10000', '10000-12000'])
    expect(segments.map((segment) => segment.durationSeconds)).toEqual([5, 5, 2])
    expect(segments.every((segment) => segment.sourceVideoUrl === 'mock://video/a')).toBe(true)
    expect(segments[0]?.reason).toContain('开场')
    expect(segments.at(-1)?.reason).toContain('收尾')

    const short = planReferenceSegmentsFromDuration('mock://video/b', 1800)
    expect(short).toHaveLength(1)
    expect(short[0]?.durationSeconds).toBe(2)
    expect(short[0]?.reason).toContain('整段原片')
  })

  it('planReferenceSegmentsForShotPlan 按时长均匀切分并匹配镜头阶段', () => {
    const segments = planReferenceSegmentsForShotPlan('mock://video/c', {
      shotPlan: [
        { stage: '开场', summary: 'a', renderPrompt: 'p' },
        { stage: '推进', summary: 'b', renderPrompt: 'p' },
        { stage: '收尾', summary: 'c', renderPrompt: 'p' },
      ],
      shotDuration: 5,
      targetDuration: 15,
    })

    expect(segments.map((segment) => `${segment.startMs}-${segment.endMs}`)).toEqual(['0-5000', '5000-10000', '10000-15000'])
    expect(segments[1]?.reason).toContain('推进')
    expect(segments[2]?.reason).toContain('收尾')
  })
})
