/**
 * 参考图 token 共享模块（后端 + Web 端复用同一实现）。
 *
 * 目标：把提示词里的「@角色名」重写为带索引的「@图片N角色名」，
 * 使提示词与提交给视频模型的参考图数组（image_url / image_urls）**严格同序**，
 * 不再依赖「数组位置默契」。
 *
 * 顺序约定（与现网 `buildVideoReferenceImageUrls` 保持一致的既有语义）：
 *   角色参考图 → 项目参考图；去重后按 `MAX_VIDEO_REFERENCE_IMAGES` 截断。
 * 注意：主视觉 / 首帧（节点 config.image_url）**不**参与本序列编号，
 * 它由各 provider 作为首个输入单独处理；本模块只负责 image_urls 侧的 token 对齐。
 *
 * 未匹配任何已知角色的 `@xxx` 原样保留，不抛错、不改写。
 */

/** 默认参考图上限。与 `MAX_VIDEO_REFERENCE_IMAGES` 保持一致（避免循环依赖，此处独立定义）。 */
export const DEFAULT_REFERENCE_TOKEN_LIMIT = 3

export interface ReferenceTokenCharacter {
  /** 角色 id，仅用于去重/调试，token 文本用 name */
  id: string
  /** 角色名，作为 `@名字` 的匹配目标与 token 展示名 */
  name: string
  /** 该角色的参考图 URL（已解析、非占位符） */
  url: string
}

export interface ReferenceTokenEntry {
  /** 'primary' | 'character' | 'project' */
  kind: 'primary' | 'character' | 'project'
  /**
   * 角色 id；主视觉图为 `__primary__`；项目参考图为空串。
   * 仅用于调试去重，token 文本用 label。
   */
  id: string
  /** token 展示名：角色名；项目参考图用 `项目参考` */
  label: string
  /** 该 token 对应的参考图 URL（与 provider 实际收到的 image_urls 同序） */
  url: string
  /** 1-based 编号，即 `@图片N` 中的 N */
  index: number
}

/** 主视觉 / 首帧锚点在参考序列里的固定 id。 */
export const PRIMARY_REFERENCE_ID = '__primary__'

export interface BuildReferenceOrderInput {
  /**
   * 主视觉 / 首帧锚点 URL。会占据编号 1，且**不占用** reference-image 名额
   * （`limit` 只约束角色与项目参考图）。多数 provider 会把它当首个输入单独处理，
   * 因此它必须排在 `references` 最前，才能与提交给模型的实际输入同序。
   */
  primaryUrl?: string
  /** 镜头出场角色（按 shot.characterIds 顺序传入），url 为空会被跳过 */
  characters: ReferenceTokenCharacter[]
  /** 项目级参考图（可为空） */
  projectUrls?: string[]
  /** 截断上限，仅作用于角色 + 项目参考图，默认 3 */
  limit?: number
}

export interface RewritePromptRefsOptions {
  /**
   * 在重写后的角色名 token 上追加的描述，例如 `（外观描述）`。
   * 传入函数则由调用方按角色 id 决定。
   */
  describe?: (entry: ReferenceTokenEntry) => string | undefined
}

/** 生成 `@图片N名字` 文本。 */
export function formatReferenceToken(entry: ReferenceTokenEntry): string {
  return `@图片${entry.index}${entry.label}`
}

/**
 * 生成提示词里的角色引用文本：命中参考序列的角色写成 `@名字`（后续由 {@link rewritePromptRefs}
 * 重写为 `@图片N名字`），未命中参考序列的保持裸名，避免产生无法解析的 token。
 * 有外观描述时统一追加在名字后的括号里。
 */
export function buildCharacterReferenceText(
  name: string,
  detail: string | undefined,
  order: ReferenceTokenEntry[],
): string {
  const trimmedName = name.trim()
  const indexed = order.some((entry) => entry.kind === 'character' && entry.label === trimmedName)
  const text = indexed ? `@${trimmedName}` : trimmedName
  const suffix = detail?.trim()
  return suffix ? `${text}（${suffix}）` : text
}

/**
 * 构建去重、截断后的有序参考映射。
 * 顺序：主视觉（若提供）→ 角色（按传入顺序）→ 项目参考；
 * 同一 URL 只保留首次出现的位置。`limit` 只截断角色 + 项目参考（主视觉不计入）。
 */
export function buildReferenceOrder(input: BuildReferenceOrderInput): ReferenceTokenEntry[] {
  const limit = Math.max(0, input.limit ?? DEFAULT_REFERENCE_TOKEN_LIMIT)
  const entries: ReferenceTokenEntry[] = []
  const seenUrls = new Set<string>()

  const primaryUrl = input.primaryUrl?.trim()
  if (primaryUrl && !seenUrls.has(primaryUrl)) {
    seenUrls.add(primaryUrl)
    entries.push({ kind: 'primary', id: PRIMARY_REFERENCE_ID, label: '', url: primaryUrl, index: 0 })
  }

  const references: ReferenceTokenEntry[] = []
  for (const character of input.characters) {
    const url = character.url?.trim()
    if (!url || seenUrls.has(url)) {
      continue
    }
    seenUrls.add(url)
    references.push({
      kind: 'character',
      id: character.id,
      label: character.name.trim(),
      url,
      index: 0,
    })
  }

  for (const rawUrl of input.projectUrls ?? []) {
    const url = rawUrl?.trim()
    if (!url || seenUrls.has(url)) {
      continue
    }
    seenUrls.add(url)
    references.push({
      kind: 'project',
      id: '',
      label: '项目参考',
      url,
      index: 0,
    })
  }

  return [...entries, ...references.slice(0, limit)].map((entry, i) => ({ ...entry, index: i + 1 }))
}

/** 取整个参考序列的 URL（与提交给视频模型的实际输入同序）。 */
export function getReferenceImageUrls(order: ReferenceTokenEntry[]): string[] {
  return order.map((entry) => entry.url)
}

/** 取参与 `@图片N` 编号的参考图（即排除主视觉锚点）。 */
export function getReferencedImageUrls(order: ReferenceTokenEntry[]): string[] {
  return order.filter((entry) => entry.kind !== 'primary').map((entry) => entry.url)
}

/** 转义正则元字符。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 把自由文本里出现的 `@角色名` 重写为 `@图片N角色名`。
 *
 * - **最长名优先**：先匹配更长的角色名，避免「小明」吃掉「小明哥」。
 * - **未匹配保留**：不命中任何 tokenEntry.label 的 `@xxx` 原样不动。
 * - **幂等**：已是 `@图片N名字` 的文本不会二次重写。
 */
export function rewritePromptRefs(
  text: string,
  order: ReferenceTokenEntry[],
  options: RewritePromptRefsOptions = {},
): string {
  if (!text || order.length === 0) {
    return text
  }

  const named = order.filter((entry) => entry.label.length > 0)
  if (named.length === 0) {
    return text
  }

  // 最长名优先，避免短名前缀抢占长名。
  const sorted = [...named].sort((a, b) => b.label.length - a.label.length)
  const alternatives = sorted.map((entry) => escapeRegExp(entry.label)).join('|')
  // @ 后跟角色名；用负向回溯禁止重复加索引（幂等），并要求名字后不是角色名续字符。
  const matcher = new RegExp(`@(?!图片\\d+(?:${alternatives}))(${alternatives})`, 'gu')

  const byLabel = new Map<string, ReferenceTokenEntry>()
  for (const entry of sorted) {
    if (!byLabel.has(entry.label)) {
      byLabel.set(entry.label, entry)
    }
  }

  return text.replace(matcher, (_match, label: string) => {
    const entry = byLabel.get(label)
    if (!entry) {
      return _match
    }
    const suffix = options.describe?.(entry)?.trim()
    return `${formatReferenceToken(entry)}${suffix ? `（${suffix}）` : ''}`
  })
}

