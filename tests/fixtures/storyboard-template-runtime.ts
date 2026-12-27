// ==================== Storyboard template instantiation (test fixture) ====================
import {
  STORYBOARD_TEMPLATE_MAX_SHOTS,
  STORYBOARD_TEMPLATE_MIN_SHOT_DURATION,
  STORYBOARD_TEMPLATE_MIN_SHOTS,
  type StoryboardTemplateDefinition,
  type StoryboardTemplateInstantiateResult,
  type StoryboardTemplateSlotValues,
} from './storyboard-template'

/** 未填槽位时，插值进 prompt 的占位文案（不应出现，因为 required 已校验） */
const PLACEHOLDER_PATTERN = /\{\{\s*slot\.([A-Za-z0-9_-]+)\s*\}\}/g

/** `{{character.KEY}}` → 角色预设的 name，与槽位占位符是两条独立的渲染分支 */
const CHARACTER_PLACEHOLDER_PATTERN = /\{\{\s*character\.([A-Za-z0-9_-]+)\s*\}\}/g

/** 无 lastIndex 副作用的占位符探测 */
const PLACEHOLDER_TEST = /\{\{\s*slot\.[A-Za-z0-9_-]+\s*\}\}/

export class StoryboardTemplateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoryboardTemplateError'
  }
}

/**
 * 用槽位值渲染单段文本。未知槽位视为空串，由调用方在 required 校验中拦截。
 */
function renderTemplateText(text: string, values: StoryboardTemplateSlotValues): string {
  return text.replace(PLACEHOLDER_PATTERN, (_match, key: string) => values[key]?.trim() ?? '')
}

/**
 * 把模板定义 + 用户填写的槽位值实例化为建流入参。
 *
 * 硬性规则（违反即抛 StoryboardTemplateError，消息面向用户）：
 * 1. 必填槽位缺失 / 值超长 -> 报错并带槽位中文标签
 * 2. 模板引用了未声明的槽位 -> 构建期错误
 * 3. shots[].characterIds 引用了不存在的角色 key -> 构建期错误
 * 4. 镜头数必须落在 [2, 12]
 * 5. 渲染后仍残留 {{...}} -> 构建期错误
 * 6. renderPrompt 至少含一个槽位占位符（否则所有用户拿到同样的视频）
 *
 * 占位符两类：`{{slot.KEY}}` 取槽位值，`{{character.KEY}}` 取角色预设的最终 name。
 * 角色名先于镜头求值，否则 `{{character.*}}` 拿不到插值后的名字。
 */
export function instantiateTemplate(
  definition: StoryboardTemplateDefinition,
  rawValues: StoryboardTemplateSlotValues,
): StoryboardTemplateInstantiateResult {
  if (definition.kind !== 'storyboard' || definition.version !== 1) {
    throw new StoryboardTemplateError('模板格式不受支持')
  }

  const slotByKey = new Map(definition.slots.map((slot) => [slot.key, slot]))
  const values: StoryboardTemplateSlotValues = {}

  for (const slot of definition.slots) {
    const raw = rawValues[slot.key]
    const value = typeof raw === 'string' ? raw.trim() : ''

    if (!value) {
      if (slot.required) {
        throw new StoryboardTemplateError(`请填写「${slot.label}」`)
      }
      values[slot.key] = slot.defaultValue?.trim() ?? ''
      continue
    }

    if (slot.maxLength && value.length > slot.maxLength) {
      throw new StoryboardTemplateError(`「${slot.label}」最多 ${slot.maxLength} 个字符`)
    }

    if (slot.type === 'select' && slot.options?.length) {
      const allowed = slot.options.some((option) => option.value === value)
      if (!allowed) {
        throw new StoryboardTemplateError(`「${slot.label}」的取值不在可选范围内`)
      }
    }

    values[slot.key] = value
  }

  for (const key of Object.keys(rawValues)) {
    if (!slotByKey.has(key)) {
      throw new StoryboardTemplateError(`模板不包含槽位「${key}」`)
    }
  }

  if (
    definition.shots.length < STORYBOARD_TEMPLATE_MIN_SHOTS ||
    definition.shots.length > STORYBOARD_TEMPLATE_MAX_SHOTS
  ) {
    throw new StoryboardTemplateError(
      `模板镜头数必须在 ${STORYBOARD_TEMPLATE_MIN_SHOTS}-${STORYBOARD_TEMPLATE_MAX_SHOTS} 之间`,
    )
  }

  const presetByKey = new Map(definition.characterPresets.map((preset) => [preset.key, preset]))

  for (const shot of definition.shots) {
    for (const characterId of shot.characterIds) {
      if (!presetByKey.has(characterId)) {
        throw new StoryboardTemplateError(`模板引用了不存在的角色「${characterId}」`)
      }
    }
    if (!PLACEHOLDER_TEST.test(shot.renderPrompt)) {
      throw new StoryboardTemplateError(`模板镜头「${shot.stage}」没有可替换的占位符`)
    }
  }

  /** 角色 key -> 最终显示名。必须在渲染镜头之前建好。 */
  const characterNames = new Map<string, string>()
  for (const preset of definition.characterPresets) {
    const slotValue = preset.nameSlot ? values[preset.nameSlot]?.trim() : ''
    characterNames.set(preset.key, slotValue || renderTemplateText(preset.name, values).trim())
  }

  const renderStrict = (text: string, context: string): string => {
    const rendered = renderTemplateText(text, values)
      .replace(CHARACTER_PLACEHOLDER_PATTERN, (_match, key: string) => characterNames.get(key) ?? '')
      .trim()
    if (rendered.includes('{{')) {
      throw new StoryboardTemplateError(`${context} 中存在未定义的占位符`)
    }
    return rendered
  }

  const characters = definition.characterPresets.map((preset) => ({
    id: preset.key,
    name: characterNames.get(preset.key) ?? preset.name,
    // summary / appearance / outfit / hairstyle 在官方种子里同样带 {{slot.*}}，
    // 不过一遍渲染就会把字面占位符带进建流入参。
    summary: renderStrict(preset.summary ?? '', '角色简介') || undefined,
    appearance: renderStrict(preset.appearance ?? '', '角色外貌') || undefined,
    outfit: renderStrict(preset.outfit ?? '', '角色服装') || undefined,
    hairstyle: renderStrict(preset.hairstyle ?? '', '角色发型') || undefined,
    voiceProfileId: preset.voiceProfileId,
  }))

  const shots = definition.shots.map((shot) => ({
    stage: renderStrict(shot.stage, '镜头阶段'),
    summary: renderStrict(shot.summary, '镜头概要'),
    renderPrompt: renderStrict(shot.renderPrompt, '镜头提示词'),
    dialogue: shot.dialogue ? renderStrict(shot.dialogue, '镜头台词') || undefined : undefined,
    emotion: shot.emotion?.trim() || undefined,
    durationSeconds: shot.durationSeconds,
    characterIds: [...shot.characterIds],
  }))

  const shotDuration = Math.max(
    STORYBOARD_TEMPLATE_MIN_SHOT_DURATION,
    Math.ceil(definition.targetDuration / shots.length),
  )

  return {
    targetDuration: definition.targetDuration,
    aspectRatio: definition.aspectRatio,
    goal: renderStrict(definition.goal, '创作目标'),
    scene: (definition.scene ? renderStrict(definition.scene, '主要场景') : '') || renderStrict(definition.goal, '创作目标'),
    shotDuration,
    beats: shots.map((shot) => shot.stage),
    shots: shots.map((shot) => ({
      ...shot,
      durationSeconds: shot.durationSeconds ?? shotDuration,
    })),
    characters,
  }
}
