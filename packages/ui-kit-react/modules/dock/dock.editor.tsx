import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react/hooks';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IDockSettings } from './dockCommon';

/** a sibling of the SAME distribution at the SAME version — a preview tree names full references */
const TEXT = '_ns_distrojs-ui_t_component_n_text_v_0_0_1';

const panelText = (id: string, slot: string, text: string) => ({
  id,
  reference: TEXT,
  slot,
  settings: { text, tone: 'default', size: 'sm' },
  children: [],
});

export default defineEditorModule({
  // an empty dock renders an empty grid — the specimen is a small workbench of three panels
  preview: {
    children: [{
      id: 'dock',
      reference: '_ns_distrojs-ui_t_component_n_dock_v_0_0_1',
      settings: {
        // NOT 'workbench': same-document localStorage — the specimen must never write over the
        // arrangement of the very workbench that is previewing it
        storageKey: 'preview',
        panels: [
          { slot: 'main', title: 'Content', dock: 'center' },
          { slot: 'side', title: 'Explorer', dock: 'left' },
          { slot: 'log', title: 'Console', dock: 'bottom' },
        ],
      },
      children: [
        panelText('dock-main', 'main', 'The center panel anchors the grid and holds the content.'),
        panelText('dock-side', 'side', 'A side panel, docked left.'),
        panelText('dock-log', 'log', 'A bottom panel.'),
      ],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<IDockSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Arrangement storage key</Text>
        <Input value={draft.storageKey}
               data-field="storageKey"
               onChange={(e) => update({ storageKey: e.target.value })} />
        <Text size="sm"
              tone="muted">The panel set (settings.panels) and their content (children by slot) are authored in the tree — no form for them yet.</Text>
      </div>
    );
  },
});
