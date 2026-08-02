// Shared shapes of the feature map. The plan itself is CONTENT: it arrives through node settings,
// so the module stays a generic renderer of any delivery plan.

/** Delivery state of a single feature. Drives the colour of its block. */
export type FeatureStatus = 'done' | 'in-progress' | 'partial' | 'none';

export interface IPlanFeature {
  id: string;
  title: string;
  summary?: string;
  /** Estimated effort in ideal days. */
  estimateDays: number;
  /** Actual effort, once the feature is closed. */
  spentDays?: number | null;
  status: FeatureStatus;
  /** Delivery wave — the priority axis: the lower the index, the sooner it is built. */
  wave: number;
  orderInWave?: number;
}

export interface IPlanWave {
  index: number;
  title: string;
  days?: number;
  /** What the product can demo once the wave is closed. */
  milestone?: string;
}

export interface IFeatureMapSettings {
  title: string;
  groupBy: 'wave' | 'status';
  waves: IPlanWave[];
  features: IPlanFeature[];
}

export const STATUS_ORDER: readonly FeatureStatus[] = ['in-progress', 'partial', 'none', 'done'];

export const STATUS_LABELS: Record<FeatureStatus, string> = {
  done: 'done',
  'in-progress': 'in progress',
  partial: 'partially there',
  none: 'not started',
};

export function statusOf(feature: IPlanFeature): FeatureStatus {
  return STATUS_LABELS[feature.status] ? feature.status : 'none';
}

/** Sum of estimates — the unit every progress number on the page is expressed in. */
export function totalDays(features: IPlanFeature[]): number {
  return features.reduce((sum, f) => sum + (f.estimateDays || 0), 0);
}
