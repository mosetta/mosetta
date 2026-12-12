import { defineEditorSide, useSettingsDraft } from '@mosetta/react/editor';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { TContentKind } from '@mosetta/content';

export default defineEditorSide({
  // the panel itself is the preview: mounted standalone it lists the app's pages live — its own
  // DI, its own requests — which is exactly what a hovering user needs to recognize it
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<{ kind?: TContentKind }>();
    return (
      <label>
        Lists
        {' '}
        <Select dataField="kind"
                ariaLabel="Lists"
                value={draft.kind ?? 'pages'}
                options={[
                  { value: 'pages', label: 'the pages' },
                  { value: 'prefabs', label: 'the prefabs' },
                ]}
                onChange={(next) => update({ kind: next as TContentKind })} />
      </label>
    );
  },
});
