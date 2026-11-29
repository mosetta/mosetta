import { defineEditorSide, useSettingsDraft } from '@mosetta/react';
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
        <select data-field="kind"
                value={draft.kind ?? 'pages'}
                onChange={(e) => update({ kind: e.target.value as TContentKind })}>
          <option value="pages">the pages</option>
          <option value="prefabs">the prefabs</option>
        </select>
      </label>
    );
  },
});
