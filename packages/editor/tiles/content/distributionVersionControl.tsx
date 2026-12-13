import type { ReactElement } from 'react';
import type { IDistributionEntry } from '@mosetta/content';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { IPaletteDraft } from './contentCommon';
import { DRAFT_VERSION_PREFIX, draftLabel } from './drafts';

export function DistributionVersionControl({ shown, deployed, drafts, draft, onSelectVersion }: {
  readonly shown: IDistributionEntry;
  readonly deployed: readonly string[];
  readonly drafts: readonly IPaletteDraft[];
  readonly draft: IPaletteDraft | null;
  readonly onSelectVersion: (value: string) => void;
}): ReactElement {
  if (deployed.length <= 1 && !drafts.length) return <span>{shown.version}</span>;
  const options = [
    ...drafts.map((d) => ({ value: `${DRAFT_VERSION_PREFIX}${d.id}`, label: draftLabel(d), group: 'Drafts — not released' })),
    ...deployed.map((version, i) => ({ value: version, label: i === 0 ? `${version}\u00A0· latest` : version, group: 'Released' })),
  ];
  return (
    <Select className="distributions__version"
            testId="distribution-version"
            ariaLabel={`The version of ${shown.title} to show`}
            searchable={options.length > 5}
            value={draft ? `${DRAFT_VERSION_PREFIX}${draft.id}` : shown.version}
            options={options}
            onChange={onSelectVersion} />
  );
}
