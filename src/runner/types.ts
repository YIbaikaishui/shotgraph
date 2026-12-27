import type { ShotgraphPorts } from '../ports/types'
import type { PrepareReferenceFixedInput } from '../reference-fixed/types'
import type {
  ShortDramaCreateInput,
  ShortDramaPlanInput,
  ShortDramaPlanResult,
} from '../short-drama/types'
import type { StartedWorkflowSummary } from '../shared/base-types'

export type { ShotgraphPorts }

/**
 * High-level facade over the three LangGraph state machines.
 * Create one with {@link createShotgraphRunner}.
 */
export interface ShotgraphRunner {
  /** Plans an original / reference-video / video-inspired storyboard and selects models. */
  plan: (input: ShortDramaPlanInput) => Promise<ShortDramaPlanResult>
  /** Materializes a storyboard into a node graph, persists it, starts it, and cleans up on start failure. */
  createAndStart: (input: ShortDramaCreateInput) => Promise<StartedWorkflowSummary>
  /** Probes, splits, prompts and clips a reference video into a fixed-template workflow, then starts it. */
  createReferenceFixedAndStart: (
    input: PrepareReferenceFixedInput,
  ) => Promise<StartedWorkflowSummary>
}
