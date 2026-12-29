/**
 * `shotgraph` director entry — review work orders for a short-drama shoot.
 *
 * The director is the layer between "the model wrote the prompts and the executor rendered the
 * shots" and "the episode ships": it plans scene / continuity / performance reviews, dispatches
 * them to injected specialist agents, keeps per-shot approval pointers against shot revisions, and
 * resumes without re-dispatching after an interruption. It decides *what still needs a human or
 * agent look*; it never generates media and never claims a model reviewed a film.
 */
export { planDirectorShoot, DIRECTOR_PLAN_TAG } from './plan'
export {
  DIRECTOR_SESSION_SCHEMA,
  DirectorSession,
  createDirectorSession,
  createDirectorSessionState,
  directorApprovals,
  directorShotPhase,
  openDirectorSession,
  resumeDirectorSession,
} from './session'
export type { DirectorSessionOptions } from './session'
export { buildDirectorRerun } from './rerun'
export type {
  DirectorApprovals,
  DirectorContinuityChange,
  DirectorContinuityExpectation,
  DirectorContinuitySpan,
  DirectorEvidence,
  DirectorRerunInput,
  DirectorRerunOutcome,
  DirectorReviewOutcome,
  DirectorReviewPort,
  DirectorReviewRequest,
  DirectorReviewResult,
  DirectorReviewers,
  DirectorScene,
  DirectorSessionState,
  DirectorShootInput,
  DirectorShootPlan,
  DirectorShotEvidence,
  DirectorShotPhase,
  DirectorShotPlan,
  DirectorShotReview,
  DirectorShotState,
  DirectorShotVerdict,
  DirectorTask,
  DirectorTaskKind,
  DirectorTaskState,
  DirectorTaskStatus,
  DirectorWorkOrder,
} from './types'
