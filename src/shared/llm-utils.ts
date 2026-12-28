export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => extractTextContent(item))
      .filter(Boolean)
      .join('')
  }

  if (!content || typeof content !== 'object') {
    return String(content ?? '')
  }

  const record = content as Record<string, unknown>
  if (typeof record.text === 'string') {
    return record.text
  }

  if (typeof record.content === 'string') {
    return record.content
  }

  if (Array.isArray(record.content)) {
    return record.content
      .map((item) => extractTextContent(item))
      .filter(Boolean)
      .join('')
  }

  return String(content)
}

export function extractJsonObject(content: string): Record<string, unknown> {
  const text = typeof content === 'string' ? content : String(content ?? '')

  // Models often wrap the payload in a markdown fence. Prefer a complete object found inside a
  // fence; only fall back to scanning the whole reply when no fence holds valid JSON.
  const fencedResults: ScannedJsonObjects = {}
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/g
  let fenced: RegExpExecArray | null
  while ((fenced = fence.exec(text)) !== null) {
    scanJsonObjects(fenced[1] ?? '', fencedResults)
  }
  if (fencedResults.lastNonEmpty) {
    return fencedResults.lastNonEmpty
  }

  const scannedResults: ScannedJsonObjects = {}
  scanJsonObjects(text, scannedResults)
  const parsed = scannedResults.lastNonEmpty ?? fencedResults.lastEmpty ?? scannedResults.lastEmpty
  if (!parsed) {
    throw new Error('Model response did not contain a JSON object')
  }

  return parsed
}

interface ScannedJsonObjects {
  lastNonEmpty?: Record<string, unknown>
  lastEmpty?: Record<string, unknown>
}

/**
 * Scans top-level balanced `{...}` spans left to right. A parsed span is skipped past its own end,
 * so nested braces are never mistaken for separate documents. Prose brace examples (`{stage}`) and
 * truncated spans are skipped, never accepted. The last non-empty object wins (models often print
 * a draft, then a correction); a bare `{}` is only returned when no non-empty object exists.
 */
function scanJsonObjects(text: string, out: ScannedJsonObjects): void {
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor)
    if (start < 0) {
      return
    }

    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === '{') {
        depth += 1
      } else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }

    if (end < 0) {
      // Unclosed brace. If it looks like the start of a real object (a quoted key follows), the
      // reply was truncated — stop rather than accept a nested fragment as a complete result.
      let next = start + 1
      while (next < text.length && /\s/.test(text[next]!)) next += 1
      if (next >= text.length || text[next] === '"') {
        return
      }
      // Otherwise it is stray prose (`注意 {stage 必填`); a later `{` can still form an object.
      cursor = start + 1
      continue
    }

    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        if (Object.keys(record).length > 0) {
          out.lastNonEmpty = record
        } else {
          out.lastEmpty = record
        }
      }
    } catch {
      // Not valid JSON (e.g. a format example in prose); keep scanning.
    }
    cursor = end + 1
  }
}

export function toTrimmedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  return value as Record<string, unknown>
}

export function asRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
}

export function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error
  }

  return new Error(typeof error === 'string' ? error : String(error))
}

/** Collect plain text of an LLM message (string content or `text` parts). */
export function getMessageText(message: { content: unknown }): string {
  const { content } = message
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === 'object' && (part as { type?: string }).type === 'text') {
          const text = (part as { text?: unknown }).text
          return typeof text === 'string' ? text : ''
        }
        return ''
      })
      .join('\n')
  }
  return ''
}
