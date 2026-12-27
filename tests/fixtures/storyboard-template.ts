// ==================== Storyboard template DSL (test fixture) ====================
// A template carries a complete per-shot storyboard script (shots). Once the user fills the
// slots, instantiateTemplate produces the workflow-input payload directly, skipping LLM planning.

/** 槽位类型：文本 / 参考图 URL / 角色引用（指向 characterPresets 的 key） / 枚举选择 */
export type StoryboardTemplateSlotType = 'text' | 'image' | 'character' | 'select'

export interface StoryboardTemplateSlotOption {
  value: string
  label: string
}

export interface StoryboardTemplateSlot {
  /**
   * 槽位标识，模板内唯一，渲染为 `{{slot.KEY}}`。
   * 字段名用 `key` 而不是 `name`，是为了与 `characterPresets[].key` 对齐，
   * 同时能直接复用 `workflow_templates.slotSchema` 里既有的
   * `WorkflowTemplateSlotSchemaItem`（那边也是 `key`），省掉一次字段名映射。
   */
  key: string
  /** 中文界面标签，校验报错时直接展示 */
  label: string
  type: StoryboardTemplateSlotType
  required: boolean
  defaultValue?: string
  /** type 为 text 时的最大字符数 */
  maxLength?: number
  /** type 为 select 时的可选项 */
  options?: StoryboardTemplateSlotOption[]
  /** 填写提示 */
  hint?: string
}

/** 模板内置角色预设，key 供 shots[].characterIds 与 {{character.KEY}} 引用 */
export interface StoryboardTemplateCharacterPreset {
  key: string
  name: string
  /** 角色名改由哪个槽位决定；该槽位为空时回落到 name 自身的插值结果 */
  nameSlot?: string
  summary?: string
  appearance?: string
  outfit?: string
  hairstyle?: string
  voiceProfileId?: string
}

export interface StoryboardTemplateShot {
  /** 剧情阶段名，同时成为 beats 项 */
  stage: string
  /** 一句话概括 */
  summary: string
  /** 画面提示词，必须含至少一个 {{slot.xxx}} 占位符 */
  renderPrompt: string
  /** 该镜台词，走 TTS 生成声轨 */
  dialogue?: string
  emotion?: string
  durationSeconds?: number
  /** 引用 characterPresets 的 key；空数组表示本镜无角色 */
  characterIds: string[]
}

export interface StoryboardTemplateDefinition {
  kind: 'storyboard'
  version: 1
  /** 目标总时长（秒），决定 shotDuration 与镜头数上限 */
  targetDuration: number
  aspectRatio: string
  /** 创作目标描述，写入项目的 goal */
  goal: string
  /**
   * 主要场景描述，写入 `ShortDramaCreateDto.scene`。
   * 缺省时回落 goal —— 留空会让每个镜头的 scene 变成
   * `围绕「主要场景」完成 XX 的关键场景推进`，编辑器里看不出地点。
   */
  scene?: string
  slots: StoryboardTemplateSlot[]
  characterPresets: StoryboardTemplateCharacterPreset[]
  shots: StoryboardTemplateShot[]
}

/** 官方模板 name 前缀，用于与 templateRegistry 系统模板隔离 */
export const STORYBOARD_TEMPLATE_NAME_PREFIX = 'storyboard:'

/** 单段时长下界与镜头数上下界 */
export const STORYBOARD_TEMPLATE_MIN_SHOT_DURATION = 5
export const STORYBOARD_TEMPLATE_MIN_SHOTS = 2
export const STORYBOARD_TEMPLATE_MAX_SHOTS = 12

/** 槽位值集合：slot.key -> 用户填写的字符串 */
export type StoryboardTemplateSlotValues = Record<string, string>

export interface StoryboardTemplateInstantiateResult {
  targetDuration: number
  aspectRatio: string
  goal: string
  /** 主要场景，缺省回落到 goal */
  scene: string
  shotDuration: number
  beats: string[]
  shots: Array<{
    stage: string
    summary: string
    renderPrompt: string
    dialogue?: string
    emotion?: string
    durationSeconds: number
    characterIds: string[]
  }>
  characters: Array<{
    id: string
    name: string
    summary?: string
    appearance?: string
    outfit?: string
    hairstyle?: string
    voiceProfileId?: string
  }>
}
