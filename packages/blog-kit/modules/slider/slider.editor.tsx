import { defineEditorModule } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { FormLabel, Input, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { ISliderSettings } from './sliderCommon';

const IMAGE = '_ns_mosetta-ui_t_component_n_image_v_0_0_1';
const picture = (id: string, seed: number) => ({
  id, reference: IMAGE, children: [],
  settings: { src: `https://picsum.photos/seed/${seed}/480/320`, alt: `Sample ${seed}`, rounded: true },
});

export default defineEditorModule<ISliderSettings>({
  // an empty strip is invisible — the specimen slides three sample pictures
  preview: {
    children: [{
      id: 'slider', reference: '_ns_mosetta-blog_t_component_n_slider_v_0_0_1', settings: { height: 200 },
      children: [picture('s1', 11), picture('s2', 12), picture('s3', 13)],
    }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Low strip', settings: { height: 120 } },
    { name: 'Tall', settings: { height: 320 } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<ISliderSettings>();
    return (
      <div className="dui-root">
        <FormLabel>Height, px</FormLabel>
        <Input type="number"
               value={draft.height}
               data-field="height"
               min={80}
               onChange={(e) => update({ height: Number(e.target.value) || 320 })} />
        <Text size="sm"
              tone="muted">Put image blocks inside; the strip snaps from one to the next.</Text>
      </div>
    );
  },
});
