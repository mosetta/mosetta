// Composition node: lays out its tree children (default slot) via the library Stack.
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react/hooks';
import { Stack } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/stack.css';
import { IStackSettings } from './stackCommon';

export default defineComponentModule<IStackSettings>({
  Component() {
    const { direction, gap, align } = useSettings<IStackSettings>();
    const children = useChildren({ max: 'many' });
    return (
      <Stack className="dui-root"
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
