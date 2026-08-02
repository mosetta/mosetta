// Feature map: the delivery plan drawn as colour-coded blocks, grouped by wave (the priority
// axis) or by status. The plan arrives as node settings — this module renders whatever it is given.
import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react/hooks';
import './featureMap.css';
import {
  FeatureStatus,
  IFeatureMapSettings,
  IPlanFeature,
  IPlanWave,
  STATUS_LABELS,
  STATUS_ORDER,
  statusOf,
  totalDays,
} from './featureMapCommon';

interface IGroup {
  key: string;
  title: string;
  meta: string;
  features: IPlanFeature[];
}

const STATUS_COLORS: Record<FeatureStatus, string> = {
  done: '#16a34a',
  'in-progress': '#2563eb',
  partial: '#d97706',
  none: '#cbd5e1',
};

function byOrder(a: IPlanFeature, b: IPlanFeature): number {
  return (a.orderInWave ?? 0) - (b.orderInWave ?? 0) || a.id.localeCompare(b.id);
}

function waveMeta(wave: IPlanWave, features: IPlanFeature[]): string {
  const days = wave.days ?? totalDays(features);
  const parts = [`${features.length} features`, `${days} d`];
  if (wave.milestone) parts.push(wave.milestone);
  return parts.join(' · ');
}

function groupsByWave(features: IPlanFeature[], waves: IPlanWave[]): IGroup[] {
  const known = new Set(waves.map((w) => w.index));
  const groups = [...waves]
    .sort((a, b) => a.index - b.index)
    .map((wave) => {
      const mine = features.filter((f) => f.wave === wave.index).sort(byOrder);
      return { key: `wave-${wave.index}`, title: `Wave ${wave.index} — ${wave.title}`, meta: waveMeta(wave, mine), features: mine };
    });
  const rest = features.filter((f) => !known.has(f.wave)).sort(byOrder);
  if (rest.length) {
    groups.push({ key: 'wave-none', title: 'Not scheduled', meta: `${rest.length} features`, features: rest });
  }
  return groups.filter((g) => g.features.length > 0);
}

function groupsByStatus(features: IPlanFeature[]): IGroup[] {
  return STATUS_ORDER
    .map((status) => {
      const mine = features.filter((f) => statusOf(f) === status).sort((a, b) => a.wave - b.wave || byOrder(a, b));
      return { key: `status-${status}`, title: STATUS_LABELS[status], meta: `${mine.length} features · ${totalDays(mine)} d`, features: mine };
    })
    .filter((g) => g.features.length > 0);
}

function daysLabel(feature: IPlanFeature): string {
  const estimate = `${feature.estimateDays} d`;
  return typeof feature.spentDays === 'number' ? `${estimate} · spent ${feature.spentDays} d` : estimate;
}

function ProgressBar({ features }: { features: IPlanFeature[] }) {
  const total = totalDays(features) || 1;
  return (
    <div className="fm-bar">
      {STATUS_ORDER.map((status) => {
        const days = totalDays(features.filter((f) => statusOf(f) === status));
        if (!days) return null;
        return (
          <div key={status}
               className="fm-bar-part"
               style={{ width: `${(days / total) * 100}%`, background: STATUS_COLORS[status] }} />
        );
      })}
    </div>
  );
}

function Legend({ features }: { features: IPlanFeature[] }) {
  return (
    <div className="fm-legend">
      {STATUS_ORDER.map((status) => {
        const mine = features.filter((f) => statusOf(f) === status);
        return (
          <span key={status}
                className="fm-legend-item">
            <i className="fm-dot"
               style={{ background: STATUS_COLORS[status] }} />
            {STATUS_LABELS[status]} — {mine.length} ({totalDays(mine)} d)
          </span>
        );
      })}
    </div>
  );
}

function PlanHeader({ title, features }: { title: string; features: IPlanFeature[] }) {
  const total = totalDays(features);
  const done = totalDays(features.filter((f) => statusOf(f) === 'done'));
  const percent = total ? Math.round((done / total) * 100) : 0;
  return (
    <header>
      <h1 className="fm-title">{title}</h1>
      <p className="fm-subtitle">{features.length} features · {total} days planned · {done} days done ({percent}%)</p>
      <ProgressBar features={features} />
      <Legend features={features} />
    </header>
  );
}

function FeatureCard({ feature }: { feature: IPlanFeature }) {
  const status = statusOf(feature);
  return (
    <article className={`fm-card fm-status-${status}`}>
      <span className="fm-card-id">{feature.id}</span>
      <span className="fm-card-title">{feature.title}</span>
      {feature.summary ? <p className="fm-card-summary">{feature.summary}</p> : null}
      <span className="fm-card-foot">
        <span>{daysLabel(feature)}</span>
        <span className="fm-badge">{STATUS_LABELS[status]}</span>
      </span>
    </article>
  );
}

function Group({ group }: { group: IGroup }) {
  return (
    <section className="fm-group">
      <div className="fm-group-head">
        <h2 className="fm-group-title">{group.title}</h2>
        <span className="fm-group-meta">{group.meta}</span>
      </div>
      <div className="fm-grid">
        {group.features.map((feature) => <FeatureCard key={feature.id}
                                                      feature={feature} />)}
      </div>
    </section>
  );
}

export default defineComponentModule<IFeatureMapSettings>({
  Component() {
    const { title, groupBy, waves, features } = useSettings<IFeatureMapSettings>();
    const groups = groupBy === 'status' ? groupsByStatus(features) : groupsByWave(features, waves);
    return (
      <div className="fm-root">
        <PlanHeader title={title}
                    features={features} />
        {groups.length
          ? groups.map((group) => <Group key={group.key}
                                         group={group} />)
          : <p className="fm-empty">No plan data in this node&apos;s settings yet.</p>}
      </div>
    );
  },
  defaultSettings() {
    return { title: 'Feature map', groupBy: 'wave', waves: [], features: [] };
  },
});
