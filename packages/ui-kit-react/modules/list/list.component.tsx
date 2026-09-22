// A list is a container by the click model: its ITEMS are child blocks, not an array setting —
// each item is picked, moved and edited like any block.
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react';
import { List } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import { IListSettings } from './listCommon';

export default defineComponentModule<IListSettings>({
  Component() {
    const { ordered } = useSettings<IListSettings>();
    const children = useChildren({ max: 'many' });
    return <List className="dui-root"
                 ordered={ordered}>{children}</List>;
  },
  defaultSettings() {
    return { ordered: false };
  },
});
