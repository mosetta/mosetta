// Composition node: lays out its tree children (default slot) via the library Stack.
import { defineComponentModule, useStyler } from '@mosetta/react';
import { useChildren, useSettings } from '@mosetta/react';
import { Stack } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/stack.css';
import { IStackSettings } from './stackCommon';

export default defineComponentModule<IStackSettings>({
  Component() {
    const styler = useStyler();
    const { direction, gap, align } = useSettings<IStackSettings>();
    const children = useChildren({ max: 'many' });
    return (
      <Stack {...styler.part('root')}
             className="dui-root"
             direction={direction}
             gap={gap}
             align={align}>
        {children}
      </Stack>
    );
  },
  defaultSettings() {
    return { direction: 'vertical', gap: 'md', align: 'stretch' };
  },
});
