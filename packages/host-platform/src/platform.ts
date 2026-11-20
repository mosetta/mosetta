/** Platform provisioning, onboarding data/tasks, and repository discovery (zero AI SDK). */
export {
  StoreTemplateError,
  accountOf,
  contentDocuments,
  contentStoreOf,
  distributionsIssue,
  hostOf,
  markSiteChanged,
  mayOn,
  mayThere,
  palettesKeyOf,
  platformDistributionsOf,
  providersFor,
  provision,
  removalStoresOf,
  removeProject,
  setDistributions,
} from './platform/provisioning';
export type {
  IAccountSummary,
  IContentStore,
  IPlatformDistribution,
  IProjectSummary,
  IProvisioning,
  IRemovableStore,
  TDistributionsResult,
  TProvisionResult,
  TRemoveResult,
} from './platform/provisioning';
export {
  onboardingNotes,
  onboardingOf,
  onboardingResources,
  onboardingTask,
  waitingTaskOf,
} from './platform/onboarding';
export type { IOnboarding, IOnboardingAnswer, IWaitingTask } from './platform/onboarding';
export {
  NOW_PAGES_MAX,
  SECTION_KINDS,
  planLines,
  planOf,
} from './platform/onboardingPlanSchema';
export type {
  IOnboardingPlan,
  IPlanPage,
  IPlanSection,
  TSectionKind,
} from './platform/onboardingPlanSchema';
export { REPOSITORIES_PATH, handleRepositories } from './platform/resources';
export type { IRepositoryReach } from './platform/resources';
