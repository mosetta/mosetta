// Categories node: the list of a blog's categories — its children, one Category block each — that
// narrows an article list on the same page to one category (`?category=<key>`).
import { defineComponentModule, useChildren, useStyler } from '@mosetta/react';
import { ICategoriesSettings } from './categoriesCommon';
import './categories.styles.css';

export default defineComponentModule<ICategoriesSettings>({
  Component() {
    const styler = useStyler();
    const children = useChildren({ max: 'many' });
    return (
      <nav {...styler.part('root')}
           className="blog-categories"
           aria-label="Categories">
        {children}
      </nav>
    );
  },
  defaultSettings() {
    return {};
  },
});
