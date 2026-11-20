/** LLM-powered platform helpers (icon drawing, onboarding interview, and plan generation). */
export {
  NOW_PAGES_MAX,
  SECTION_KINDS,
  onboardingPlan,
  planLines,
  planOf,
} from './platform/onboardingPlan';
export type {
  IOnboardingPlan,
  IPlanInput,
  IPlanPage,
  IPlanSection,
  TSectionKind,
} from './platform/onboardingPlan';
export {
  jsonOf,
  nextQuestion,
  questionOf,
  readWish,
  wishReadOf,
} from './platform/interview';
export type {
  IInterviewAnswer,
  IInterviewInput,
  IInterviewModel,
  IQuestion,
  IWishRead,
  TNextQuestion,
} from './platform/interview';
export {
  ICON_ANGLES,
  drawIcon,
  iconPrompt,
} from './platform/icons';
export type { IIconBrief } from './platform/icons';
