import { buildCreateGraph } from './create-graph'
import { buildPlanGraph } from './plan-graph'
import { buildReferenceFixedGraph } from './reference-fixed-graph'
import { resolveEffectiveReferenceCast } from '../short-drama/helpers'
import { resolveLlmPort } from '../ports/types'
import type { ShotgraphPorts, ShotgraphRunner } from './types'
import type { ShortDramaCreateInput } from '../short-drama/types'
import { requireDefined } from './shared'

export function createShotgraphRunner(ports: ShotgraphPorts): ShotgraphRunner {
  const resolvedPorts: ShotgraphPorts = {
    llm: resolveLlmPort(ports.llm),
    modelSelection: ports.modelSelection,
    media: ports.media,
    workflow: ports.workflow,
  }

  const planGraph = buildPlanGraph(resolvedPorts)
  const createGraph = buildCreateGraph(resolvedPorts)
  const referenceFixedGraph = buildReferenceFixedGraph(resolvedPorts)

  return {
    async plan(input) {
      const state = await planGraph.invoke({ input })
      return requireDefined(state.result, 'PLAN_RESULT_REQUIRED', 'Storyboard plan result is missing.')
    },
    async createAndStart(input) {
      // Cast fallback must happen before entering the graph so both createAndStart and
      // prepareWorkflowDraft share identical character-card behaviour.
      const state = await createGraph.invoke({
        input: normalizeCreateInput(input),
      })
      if (state.startError) {
        throw state.startError
      }
      return requireDefined(state.result, 'WORKFLOW_START_REQUIRED', 'Workflow start result is missing.')
    },
    async createReferenceFixedAndStart(input) {
      const state = await referenceFixedGraph.invoke({ input })
      if (state.startError) {
        throw state.startError
      }
      return requireDefined(state.result, 'WORKFLOW_START_REQUIRED', 'Reference-fixed workflow start result is missing.')
    },
  }
}

function normalizeCreateInput(input: ShortDramaCreateInput): ShortDramaCreateInput {
  return {
    ...input,
    referenceCast: resolveEffectiveReferenceCast(input),
  }
}

export type * from './types'
