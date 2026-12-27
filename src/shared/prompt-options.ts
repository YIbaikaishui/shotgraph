/**
 * Prompt configuration shared by every prompt builder.
 *
 * - `brandName` is injected wherever a prompt introduces the assistant ("You are Shotgraph's ...").
 *   It never leaks into generated media; pass `{ brandName: 'Your Studio' }` to white-label the prompts.
 * - `locale` selects the prompt template language. `zh` templates are the reference quality bar;
 *   `en` templates are first-class equivalents for English-speaking pipelines.
 * - `titlePrefix` overrides the prefix used by generated workflow titles (default `${brandName} - `).
 */
export type PromptLocale = 'zh' | 'en'

export interface PromptOptions {
  brandName?: string
  locale?: PromptLocale
  titlePrefix?: string
}

export interface ResolvedPromptOptions {
  brandName: string
  locale: PromptLocale
  titlePrefix: string
}

export const DEFAULT_BRAND_NAME = 'Shotgraph'
export const DEFAULT_PROMPT_LOCALE: PromptLocale = 'zh'

const BRANDING_PATTERN = /[\r\n\t]/

export function resolvePromptOptions(options?: PromptOptions): ResolvedPromptOptions {
  const rawBrand = options?.brandName?.trim()
  const brandName = rawBrand && !BRANDING_PATTERN.test(rawBrand) ? rawBrand : DEFAULT_BRAND_NAME
  const locale: PromptLocale = options?.locale === 'en' ? 'en' : DEFAULT_PROMPT_LOCALE
  const titlePrefix = options?.titlePrefix !== undefined
    ? options.titlePrefix
    : `${brandName} - `
  return { brandName, locale, titlePrefix }
}

export function isEnglishPrompts(options?: PromptOptions): boolean {
  return resolvePromptOptions(options).locale === 'en'
}
