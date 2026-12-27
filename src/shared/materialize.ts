import type {
  StoryboardBeat,
  StoryboardShot,
  WorkflowEdge,
  WorkflowNode,
  MaterializeStoryboardInput,
  MaterializedStoryboard,
} from './workflow-types'
import type { WorkflowCharacter } from './base-types'
import {
  MAX_SHOT_CHARACTER_REFERENCES,
  MAX_VIDEO_REFERENCE_IMAGES,
  buildCharacterTriviewPrompt,
} from '../short-drama/constants'
import {
  buildCharacterReferenceText,
  buildReferenceOrder,
  rewritePromptRefs,
  type ReferenceTokenEntry,
} from './reference-tokens'

function resolveBeatForShot(shot: StoryboardShot): StoryboardBeat {
  return {
    id: shot.id,
    type: shot.beatType,
    title: shot.title,
    summary: shot.action,
    sortOrder: 0,
  }
}

function getCharacterSummaryForShot(shot: StoryboardShot, characters: WorkflowCharacter[]): string {
  const matchedCharacters = characters.filter((character) => shot.characterIds.includes(character.id))
  return matchedCharacters.map((character) => {
    const detailText = [
      character.summary,
      character.appearance,
      character.outfit,
      character.hairstyle,
      character.props,
      character.style,
    ]
      .filter((value): value is string => Boolean(value?.trim()))
      .slice(0, 3)
      .join('，')

    return detailText ? `${character.name}（${detailText}）` : character.name
  }).join('；')
}

/** 取角色身份描述（前 3 个非空字段），用于提示词 token 的括号描述。 */
function buildCharacterDetailText(character: WorkflowCharacter): string {
  return [
    character.summary,
    character.appearance,
    character.outfit,
    character.hairstyle,
    character.props,
    character.style,
  ]
    .filter((value): value is string => Boolean(value?.trim()))
    .slice(0, 3)
    .join('，')
}

/**
 * 构建镜头内角色的提示词片段：命中参考序列的角色写成 `@名字`，由 `rewritePromptRefs`
 * 确定性重写为 `@图片N名字`；未命中参考序列的保持裸名，避免产生无效 token。
 */
function buildShotCharacterPromptBlock(
  shot: StoryboardShot,
  characters: WorkflowCharacter[],
  order: ReferenceTokenEntry[],
): string {
  return characters
    .filter((character) => shot.characterIds.includes(character.id))
    .map((character) => buildCharacterReferenceText(
      character.name,
      buildCharacterDetailText(character),
      order,
    ))
    .join('；')
}

/**
 * 为镜头构建「主视觉 → 角色 → 项目参考」的 token 顺序（与注入的 image_urls 严格同序）。
 * 主视觉锚点固定占编号 1（不计入参考图名额）；角色名/描述来自 WorkflowCharacter。
 */
function buildShotReferenceOrder(
  shot: StoryboardShot,
  characters: WorkflowCharacter[],
  projectUrls: string[] | undefined,
  characterUrls?: Map<string, string>,
  primaryUrl?: string,
): ReferenceTokenEntry[] {
  return buildReferenceOrder({
    primaryUrl,
    characters: characters
      .filter((character) => shot.characterIds.includes(character.id))
      .map((character) => ({
        id: character.id,
        name: character.name,
        url: characterUrls?.get(character.id) ?? '',
      })),
    projectUrls,
    limit: MAX_VIDEO_REFERENCE_IMAGES,
  })
}

function buildVideoNodePrompt(
  input: MaterializeStoryboardInput,
  shot: StoryboardShot,
  order: ReferenceTokenEntry[] = [],
): string {
  const beat = resolveBeatForShot(shot)
  const characterBlock = buildShotCharacterPromptBlock(shot, input.characters, order)
  return rewritePromptRefs([
    `镜头标题：${shot.title}。`,
    `阶段：${beat.title}。`,
    `场景：${shot.scene}。`,
    `动作：${shot.action}。`,
    `情绪：${shot.emotion || '情绪自然推进'}。`,
    `运镜：${shot.camera || '平稳推进'}。`,
    characterBlock ? `角色：${characterBlock}。` : '',
    `风格：主题 ${input.project.concept}；画幅 ${input.project.aspectRatio}。`,
    shot.promptDraft ? `补充要求：${shot.promptDraft}。` : '',
    '限制：主体明确、动作连贯、情绪自然，不要字幕、水印、贴纸、logo 和多余文字。',
  ].filter(Boolean).join(' '), order)
}

function buildReferenceVideoEditPrompt(
  input: MaterializeStoryboardInput,
  shot: StoryboardShot,
  order: ReferenceTokenEntry[] = [],
): string {
  const beat = resolveBeatForShot(shot)
  const characterBlock = buildShotCharacterPromptBlock(shot, input.characters, order)
  const keepRules = input.project.keepRules?.map((item) => item.trim()).filter(Boolean) ?? []
  return rewritePromptRefs([
    `这是参考视频分段编辑镜头：${shot.title}。`,
    `阶段：${beat.title}。`,
    shot.referenceSegment ? `对应原片时间段：${shot.referenceSegment.startMs} - ${shot.referenceSegment.endMs}。` : '',
    input.project.referenceAnalysis?.originalVideoSummary ? `原片整体理解：${input.project.referenceAnalysis.originalVideoSummary}。` : '',
    input.project.referenceAnalysis?.relationshipSummary ? `角色关系：${input.project.referenceAnalysis.relationshipSummary}。` : '',
    input.project.referenceAnalysis?.rhythmSummary ? `关键节奏：${input.project.referenceAnalysis.rhythmSummary}。` : '',
    input.project.referenceAnalysis?.endingBeat ? `结尾停顿：${input.project.referenceAnalysis.endingBeat}。` : '',
    keepRules.length > 0 ? `保留规则：${keepRules.join('；')}。` : '',
    input.project.replaceIntent?.trim() ? `替换目标：${input.project.replaceIntent.trim()}。` : '',
    shot.sourceSummary ? `原片内容分析：${shot.sourceSummary}。` : '',
    shot.editInstruction ? `本段修改要求：${shot.editInstruction}。` : '',
    `场景：${shot.scene}。`,
    `动作：${shot.action}。`,
    `情绪：${shot.emotion || '情绪自然推进'}。`,
    `运镜：${shot.camera || '平稳推进'}。`,
    characterBlock ? `角色：${characterBlock}。` : '',
    `风格：主题 ${input.project.concept}；画幅 ${input.project.aspectRatio}。`,
    shot.lockedIdentityPolicy === 'keep-face-and-identity'
      ? '必须保持同一人物身份与脸部特征不变，不要把主体替换成另一个人。'
      : '优先保持主体连续性。',
    shot.outfitChangePolicy === 'preserve'
      ? '服装保持与原片一致。'
      : '除非用户明确提出，否则不要主动改服装。',
    shot.hairstyleChangePolicy === 'preserve'
      ? '发型保持与原片一致。'
      : '除非用户明确提出，否则不要主动改发型。',
    shot.promptDraft ? `最终编辑指令：${shot.promptDraft}。` : '',
    '允许修改背景、动作、氛围、镜头细节和画面风格，不要字幕、水印、贴纸、logo 和多余文字。',
  ].filter(Boolean).join(' '), order)
}

function appendComposeNode(
  shots: StoryboardShot[],
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  startX: number,
): void {
  if (shots.length <= 1) {
    return
  }

  const composeNodeId = 'compose-final'
  nodes.push({
    id: composeNodeId,
    type: 'compose',
    title: '合成成片',
    position: {
      x: startX + (shots.length - 1) * 280,
      y: 430,
    },
    config: {
      inputNodeIds: shots.map((shot) => shot.linkedNodeIds[0]).filter((id): id is string => Boolean(id)),
      compose_mode: 'concat',
    },
  })

  for (const shot of shots) {
    const nodeId = shot.linkedNodeIds[0]
    if (!nodeId) {
      continue
    }

    edges.push({
      id: `edge-${nodeId}-${composeNodeId}`,
      sourceNodeId: nodeId,
      targetNodeId: composeNodeId,
    })
  }
}

function buildReferenceGraph(
  input: MaterializeStoryboardInput,
  providerFallbackPolicy: 'strict' | 'allow-cheaper-fallback',
): MaterializedStoryboard {
  const nodes: WorkflowNode[] = []
  const edges: WorkflowEdge[] = []
  const shots = input.shots.map((shot, index) => {
    const nodeId = `video-shot-${index + 1}`
    const sourceVideoUrl = shot.referenceSegment?.clipUrl?.trim()
      || shot.referenceSegment?.sourceVideoUrl?.trim()
      || undefined
    // 主视觉走 config.image_url 单独槽位，不参与 `@图片N` 编号；
    // image_urls 与 @图片N 严格同序（仅项目参考图，主视觉不重复计入）。
    const referenceOrder = buildShotReferenceOrder(
      shot,
      input.characters,
      input.project.referenceImageUrls,
    )

    nodes.push({
      id: nodeId,
      type: 'video',
      title: shot.title,
      description: shot.action,
      position: { x: 180 + index * 280, y: 220 },
      config: {
        prompt: input.project.workflowMode === 'ai_short'
          ? buildReferenceVideoEditPrompt(input, shot, referenceOrder)
          : buildVideoNodePrompt(input, shot, referenceOrder),
        model: shot.preferredVideoModel?.trim() || input.project.preferredVideoModel,
        duration: shot.duration,
        resolution: input.project.preferredVideoResolution?.trim() || undefined,
        providerFallbackPolicy,
        mode: 'video-edit',
        aspect_ratio: input.project.aspectRatio,
        quality: 'standard',
        image_url: input.project.primaryImageUrl?.trim() || undefined,
        image_urls: input.project.referenceImageUrls,
        sourceVideoUrl,
        character: getCharacterSummaryForShot(shot, input.characters) || undefined,
      },
    })

    return {
      ...shot,
      linkedNodeIds: [nodeId],
    }
  })

  appendComposeNode(shots, nodes, edges, 180)
  return {
    beats: input.beats,
    shots,
    nodes,
    edges,
  }
}

function buildGeneratedGraph(input: MaterializeStoryboardInput): MaterializedStoryboard {
  const nodes: WorkflowNode[] = []
  const edges: WorkflowEdge[] = []
  const primaryImageNodeId = 'ai-short-primary-image'
  const primaryImageSeedUrl = input.project.primaryImageUrl?.trim()
    || input.project.referenceImageUrls?.[0]
    || undefined

  const { nodes: characterCardNodes, cardNodeIdsByCharacterId } = buildCharacterCardNodes(input.characters)
  nodes.push(...characterCardNodes)

  nodes.push({
    id: primaryImageNodeId,
    type: 'image',
    title: '主角 / 主视觉图',
    description: '为 ai-short 内置工作流先生成稳定主视觉',
    position: { x: 180, y: 60 + characterCardNodes.length * 220 },
    config: {
      prompt: [
        '先为这条 ai-short 内置工作流生成一张稳定的主角 / 主视觉图片。',
        `主题：${input.project.concept}。`,
        input.shots[0]?.scene ? `核心场景：${input.shots[0].scene}。` : '',
        input.shots[0]?.action ? `首镜头动作：${input.shots[0].action}。` : '',
        input.shots[0]?.emotion ? `主情绪：${input.shots[0].emotion}。` : '',
        `整体画幅：${input.project.aspectRatio}。`,
        '要求主体清晰、服装和五官稳定，不要字幕、水印、贴纸、logo 和多余文字。',
      ].filter(Boolean).join(' '),
      image_url: primaryImageSeedUrl,
    },
  })

  const shots = input.shots.map((shot, index) => {
    const nodeId = `video-shot-${index + 1}`
    // Characters that actually appear in this shot, in shot.characterIds order. Both the injected
    // character cards (image_urls) and the @图片N numbering derive from this same order, so the
    // prompt tokens can never drift from the reference-image array even when an LLM lists a
    // second character first.
    const shotCharacters = [...new Set(shot.characterIds)]
      .map((characterId) => input.characters.find((character) => character.id === characterId))
      .filter((character): character is WorkflowCharacter => Boolean(character))
    const shotCharacterCardNodeIds = resolveShotCharacterCardNodeIds(shot, cardNodeIdsByCharacterId)
    const primaryUrl = `{{${primaryImageNodeId}.output_url}}`
    // 主视觉走 config.image_url 单独槽位，不参与 `@图片N` 编号也不占参考名额；
    // image_urls 只装角色卡 + 项目参考，与 reference-tokens 的编号顺序严格一致。
    const imageUrls = [
      ...shotCharacterCardNodeIds.map((cardNodeId) => `{{${cardNodeId}.output_url}}`),
      ...(input.project.referenceImageUrls ?? []),
    ].slice(0, MAX_VIDEO_REFERENCE_IMAGES)
    // Only characters that actually received a card slot (the budget is MAX_SHOT_CHARACTER_REFERENCES)
    // enter the numbered reference order; characters over budget stay as bare descriptions.
    const injectedCardIds = new Set(shotCharacterCardNodeIds)
    const characterCardUrlByCharacterId = new Map<string, string>()
    for (const character of shotCharacters) {
      const cardNodeId = cardNodeIdsByCharacterId.get(character.id)
      if (cardNodeId && injectedCardIds.has(cardNodeId)) {
        characterCardUrlByCharacterId.set(character.id, `{{${cardNodeId}.output_url}}`)
      }
    }
    const referenceOrder = buildShotReferenceOrder(
      shot,
      shotCharacters,
      input.project.referenceImageUrls,
      characterCardUrlByCharacterId,
    )

    nodes.push({
      id: nodeId,
      type: 'video',
      title: shot.title,
      description: shot.action,
      position: { x: 180 + index * 280, y: 220 },
      config: {
        prompt: buildVideoNodePrompt(input, shot, referenceOrder),
        model: shot.preferredVideoModel?.trim() || input.project.preferredVideoModel,
        duration: shot.duration,
        resolution: input.project.preferredVideoResolution?.trim() || undefined,
        providerFallbackPolicy: 'strict',
        mode: 'image-reference',
        aspect_ratio: input.project.aspectRatio,
        quality: 'standard',
        image_url: primaryUrl,
        image_urls: imageUrls.length > 0 ? imageUrls : undefined,
        character: getCharacterSummaryForShot(shot, input.characters) || undefined,
      },
    })

    edges.push({
      id: `edge-${primaryImageNodeId}-${nodeId}`,
      sourceNodeId: primaryImageNodeId,
      targetNodeId: nodeId,
    })

    for (const cardNodeId of shotCharacterCardNodeIds) {
      edges.push({
        id: `edge-${cardNodeId}-${nodeId}`,
        sourceNodeId: cardNodeId,
        targetNodeId: nodeId,
      })
    }

    return {
      ...shot,
      linkedNodeIds: [nodeId],
    }
  })

  appendComposeNode(shots, nodes, edges, 180)
  return {
    beats: input.beats,
    shots,
    nodes,
    edges,
  }
}

function buildVideoInspiredImagePrompt(
  input: MaterializeStoryboardInput,
  shot: StoryboardShot,
): string {
  const characterSummary = getCharacterSummaryForShot(shot, input.characters)
  return [
    `场景：${shot.scene}。`,
    `动作：${shot.action}。`,
    `情绪：${shot.emotion || '自然'}。`,
    characterSummary ? `角色：${characterSummary}。` : '',
    `画幅：${input.project.aspectRatio}。`,
    shot.promptDraft ? `补充：${shot.promptDraft}。` : '',
    '要求主体清晰、角色面部特征准确，不要字幕、水印、贴纸、logo 和多余文字。',
  ].filter(Boolean).join(' ')
}

function resolveCharacterPortraitUrls(
  shot: StoryboardShot,
  characters: WorkflowCharacter[],
): string[] {
  const matched = characters.filter((c) => shot.characterIds.includes(c.id))
  const urls: string[] = []
  for (const character of matched) {
    if (character.portraitUrls?.length) {
      urls.push(...character.portraitUrls)
    }
  }
  return urls
}

/**
 * 取该镜头第一个角色的音色档案 id。
 * 一个镜头只有一条音轨，多人同框时以第一个角色为准。
 */
function resolveShotVoiceProfileId(
  shot: StoryboardShot,
  characters: WorkflowCharacter[],
): string | undefined {
  for (const characterId of shot.characterIds) {
    const matched = characters.find((c) => c.id === characterId)
    const voiceProfileId = matched?.voiceProfileId?.trim()
    if (voiceProfileId) {
      return voiceProfileId
    }
  }
  return undefined
}

/**
 * 把角色身份描述压成一段可用于生成参考图的文本。
 * 只取前 3 个非空字段，避免提示词过长稀释主体特征。
 */
function buildCharacterIdentityText(character: WorkflowCharacter): string {
  const detailText = [
    character.summary,
    character.appearance,
    character.outfit,
    character.hairstyle,
    character.props,
    character.style,
  ]
    .filter((value): value is string => Boolean(value?.trim()))
    .slice(0, 3)
    .join('，')

  return detailText || character.name
}

/**
 * 为每个角色创建三视图设定图节点。
 * 这是角色一致性的锚点：后续所有镜头引用这里产出的图，而不是每个镜头重新抽卡。
 */
function buildCharacterCardNodes(characters: WorkflowCharacter[]): {
  nodes: WorkflowNode[]
  cardNodeIdsByCharacterId: Map<string, string>
} {
  const nodes: WorkflowNode[] = []
  const cardNodeIdsByCharacterId = new Map<string, string>()

  characters.forEach((character, index) => {
    if (!character.name.trim()) {
      return
    }

    const nodeId = `charcard-${index + 1}`
    const portraitSeedUrl = character.portraitUrls?.[0]?.trim() || undefined

    nodes.push({
      id: nodeId,
      type: 'image',
      title: `${character.name} - 角色设定图`,
      description: `角色三视图锚点：用正/侧/背三视图锁定 ${character.name} 的五官、轮廓与服装`,
      position: { x: 180, y: 60 + index * 220 },
      config: {
        prompt: buildCharacterTriviewPrompt(buildCharacterIdentityText(character), character.style),
        image_url: portraitSeedUrl,
      },
    })

    cardNodeIdsByCharacterId.set(character.id, nodeId)
  })

  return { nodes, cardNodeIdsByCharacterId }
}

/**
 * 解析单个镜头应绑定的角色卡节点 ID。
 * 只取该镜头真实出现的角色，避免把所有角色的图平铺进每个镜头导致角色互相污染。
 */
function resolveShotCharacterCardNodeIds(
  shot: StoryboardShot,
  cardNodeIdsByCharacterId: Map<string, string>,
): string[] {
  return shot.characterIds
    .map((characterId) => cardNodeIdsByCharacterId.get(characterId))
    .filter((nodeId): nodeId is string => Boolean(nodeId))
    .slice(0, MAX_SHOT_CHARACTER_REFERENCES)
}

function buildVideoInspiredGraph(input: MaterializeStoryboardInput): MaterializedStoryboard {
  const nodes: WorkflowNode[] = []
  const edges: WorkflowEdge[] = []
  const imageModel = input.project.preferredImageModel?.trim() || undefined

  const shots = input.shots.map((shot, index) => {
    const imageNodeId = `image-shot-${index + 1}`
    const videoNodeId = `video-shot-${index + 1}`
    // 台词非空时才建音频节点：TTS 只认 script，空台词会直接失败。
    const dialogue = shot.dialogue?.trim()
    const audioNodeId = dialogue ? `audio-shot-${index + 1}` : undefined
    // 首帧场景图占掉 1 个参考图名额，剩余名额才分给角色肖像。
    const portraitUrls = resolveCharacterPortraitUrls(shot, input.characters)
      .slice(0, MAX_SHOT_CHARACTER_REFERENCES)

    nodes.push({
      id: imageNodeId,
      type: 'image',
      title: `${shot.title} - 场景图`,
      description: shot.action,
      position: { x: 180 + index * 320, y: 60 },
      config: {
        prompt: buildVideoInspiredImagePrompt(input, shot),
        model: imageModel,
        image_urls: portraitUrls.length > 0 ? portraitUrls : undefined,
      },
    })

    nodes.push({
      id: videoNodeId,
      type: 'video',
      title: shot.title,
      description: shot.action,
      position: { x: 180 + index * 320, y: 280 },
      config: {
        prompt: buildVideoNodePrompt(input, shot),
        model: shot.preferredVideoModel?.trim() || input.project.preferredVideoModel,
        duration: shot.duration,
        resolution: input.project.preferredVideoResolution?.trim() || undefined,
        providerFallbackPolicy: 'strict',
        mode: 'image-to-video',
        aspect_ratio: input.project.aspectRatio,
        quality: 'standard',
        image_url: `{{${imageNodeId}.output_url}}`,
        image_urls: portraitUrls.length > 0 ? portraitUrls : undefined,
        character: getCharacterSummaryForShot(shot, input.characters) || undefined,
        audio_url: audioNodeId ? `{{${audioNodeId}.audio_url}}` : undefined,
      },
    })

    edges.push({
      id: `edge-${imageNodeId}-${videoNodeId}`,
      sourceNodeId: imageNodeId,
      targetNodeId: videoNodeId,
    })

    if (audioNodeId && dialogue) {
      nodes.push({
        id: audioNodeId,
        type: 'audio',
        title: `${shot.title} - 台词`,
        description: dialogue,
        position: { x: 180 + index * 320, y: 170 },
        config: {
          text_to_speech: true,
          script: dialogue,
          model: input.project.preferredAudioModel?.trim() || undefined,
          voice: resolveShotVoiceProfileId(shot, input.characters),
        },
      })

      edges.push({
        id: `edge-${audioNodeId}-${videoNodeId}`,
        sourceNodeId: audioNodeId,
        targetNodeId: videoNodeId,
      })
    }

    return {
      ...shot,
      linkedNodeIds: [videoNodeId],
    }
  })

  appendComposeNode(shots, nodes, edges, 180)
  return {
    beats: input.beats,
    shots,
    nodes,
    edges,
  }
}

export function materializeAiShortStoryboard(
  input: MaterializeStoryboardInput,
): MaterializedStoryboard {
  if (input.project.workflowMode === 'ai_short_reference_fixed') {
    return buildReferenceGraph(input, 'strict')
  }

  if (input.project.workflowMode === 'ai_short_video_inspired') {
    return buildVideoInspiredGraph(input)
  }

  if (input.project.referenceVideoUrl?.trim()) {
    return buildReferenceGraph(input, 'strict')
  }

  return buildGeneratedGraph(input)
}