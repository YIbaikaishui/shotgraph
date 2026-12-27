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
  const jsonMatch = content.match(/\{[\s\S]*\}/)
  if (!jsonMatch) {
    throw new Error('Model response did not contain a JSON object')
  }

  const parsed = JSON.parse(jsonMatch[0]) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model response JSON is not an object')
  }

  return parsed as Record<string, unknown>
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
