import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { ISliderSettings } from './sliderCommon';

const IMAGE = '_ns_distrojs-ui_t_component_n_image_v_0_0_1';
const picture = (id: string, seed: number) => ({
  id, reference: IMAGE, children: [],
  settings: { src: `https://picsum.photos/seed/${seed}/480/320`, alt: `Sample ${seed}`, rounded: true },
});

export default defineEditorModule({
  // an empty strip is invisible — the specimen slides three sample pictures
  preview: {
    children: [{
      id: 'slider', reference: '_ns_distrojs-blog_t_component_n_slider_v_0_0_1', settings: { height: 200 },
      children: [picture('s1', 11), picture('s2', 12), picture('s3', 13)],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<ISliderSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Height, px</Text>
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
