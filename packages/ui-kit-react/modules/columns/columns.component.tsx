// Columns node: its children side by side, each column as wide as the template says (`1fr 1fr`,
// `2fr 1fr`) — and, on a narrow screen, one under another. A hero of words and a picture, a
// footer of link groups.
import { defineComponentModule, useChildren, useSettings, useStyler } from '@mosetta/react';
import { cleanLength, cleanTemplate, IColumnsSettings } from './columnsCommon';
import './columns.styles.css';

export default defineComponentModule<IColumnsSettings>({
  Component() {
    const styler = useStyler();
    const { template, gap, align, stackOnMobile } = useSettings<IColumnsSettings>();
    const children = useChildren({ max: 'many' });
    return (
      <div {...styler.part('root')}
           className="ui-columns"
           data-stack-on-mobile={stackOnMobile !== false ? '' : undefined}
           style={{ gridTemplateColumns: cleanTemplate(template ?? ''), gap: cleanLength(gap ?? ''), alignItems: align ?? 'start' }}>
        {children}
      </div>
    );
  },
  defaultSettings() {
    return { template: '1fr 1fr', gap: '32px', align: 'center', stackOnMobile: true };
  },
});
