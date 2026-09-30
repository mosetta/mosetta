// Section node: a band across the whole width of the page — its own background, its own height —
// with the content held in a column in the middle. A page is a stack of sections: a hero, a list,
// a call to action. The band and the column are styled apart (the styler's `root` and `inner`).
import { defineComponentModule, useChildren, useStyler } from '@mosetta/react';
import { ISectionSettings } from './sectionCommon';
import './section.styles.css';

export default defineComponentModule<ISectionSettings>({
  Component() {
    const styler = useStyler();
    const children = useChildren({ max: 'many' });
    return (
      <section {...styler.part('root')}
               className="ui-section">
        <div {...styler.part('inner')}
             className="ui-section__inner">
          {children}
        </div>
      </section>
    );
  },
  defaultSettings() {
    return {};
  },
});
