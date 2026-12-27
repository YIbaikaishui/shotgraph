/**
 * Error type shared by every shotgraph module.
 * `code` is a stable, machine-readable identifier that hosts can map to their own error responses.
 */
export class ShotgraphError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ShotgraphError'
    this.code = code
  }
}

/** Raised when the reference-video plot parser rejects a model response. */
export const PLOT_PARSE_FAILED = 'PLOT_PARSE_FAILED'

export function assertCondition(
  condition: boolean,
  code: string,
  message: string,
): asserts condition {
  if (!condition) {
    throw new ShotgraphError(code, message)
  }
}
