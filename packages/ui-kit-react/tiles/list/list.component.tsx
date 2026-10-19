// A list is a container by the click model: its ITEMS are child blocks, not an array setting —
// each item is picked, moved and edited like any block.
import { defineComponentSide, useStyler } from '@mosetta/react';
import { useChildren, useSettings } from '@mosetta/react';
import { List } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import { IListSettings } from './listCommon';

export default defineComponentSide<IListSettings>({
  Component() {
    const styler = useStyler();
    const { ordered } = useSettings<IListSettings>();
    const children = useChildren({ max: 'many' });
    return <List {...styler.part('root')}
                 className="dui-root"
                 ordered={ordered}>{children}</List>;
  },
  defaultSettings() {
    return { ordered: false };
  },
});
