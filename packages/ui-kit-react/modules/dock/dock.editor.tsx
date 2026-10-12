import { defineEditorModule } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { FormLabel, Input, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { IDockSettings } from './dockCommon';

/** a sibling of the SAME distribution at the SAME version — a preview tree names full references */
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';

const panelText = (id: string, text: string) => ({
  id,
  reference: TEXT,
  settings: { text, tone: 'default', size: 'sm' },
  children: [],
});

export default defineEditorModule({
  // an empty dock renders an empty grid — the specimen is a small workbench of three panels
  preview: {
    children: [{
      id: 'dock',
      reference: '_ns_mosetta-ui_t_component_n_dock_v_0_0_1',
      settings: {
        // NOT 'workbench': a preview realm never persists at all, but a distinct name keeps
        // the specimen honest even if it ever renders outside one
        storageKey: 'preview',
        // each panel names the child that fills it (IDockPanel)
        panels: [
          { id: 'main', child: 'dock-main', title: 'Content', dock: 'center' },
          { id: 'side', child: 'dock-side', title: 'Explorer', dock: 'left' },
          { id: 'log', child: 'dock-log', title: 'Console', dock: 'bottom' },
        ],
      },
      children: [
        panelText('dock-main', 'The center panel anchors the grid and holds the content.'),
        panelText('dock-side', 'A side panel, docked left.'),
        panelText('dock-log', 'A bottom panel.'),
      ],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<IDockSettings>();
    return (
      <div className="dui-root">
        <FormLabel>Arrangement query parameter</FormLabel>
        <Input value={draft.storageKey}
               data-field="storageKey"
               onChange={(e) => update({ storageKey: e.target.value })} />
        <Text size="sm"
              tone="muted">The panel set (settings.panels) and the children that fill them are authored in the tree — no form for them yet.</Text>
      </div>
    );
  },
});
