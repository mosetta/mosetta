/**
 * @doc Categories
 *
 * A row of category links that narrows an {@link articleList} on the same page to one category.
 * Its children are {@link category} blocks, one per category — as a rule one with an empty key
 * first, for every article — and it draws nothing else: a row without children is empty, which is
 * why its preview in the palette shows a sample row of three. It has one part to restyle, `root`,
 * the row itself.
 */

/**
 * @topic How the three blocks work together
 *
 * Each {@link category} child links to this same page with `?category=<key>` (the empty key
 * clears the parameter) and marks itself current while that key is in the address. An
 * {@link articleList} on the page reads the same parameter and shows only the articles whose meta
 * names that category. Nothing is wired by hand: the three meet through the page's address, so
 * the row works on any page that holds a list — and the list ignores it when its
 * `filterByCategory` is off.
 */

// Categories node: the list of a blog's categories — its children, one Category block each — that
// narrows an article list on the same page to one category (`?category=<key>`).
import { defineComponentSide, useChildren, useIsPreviewMode, useStyler } from '@mosetta/react';
import { ICategoriesSettings } from './categoriesCommon';
import './categories.styles.css';

const PREVIEW_CATEGORIES = ['All articles', 'Guides', 'Updates'] as const;

function CategoriesPreviewPlaceholder() {
  return (
    <>
      {PREVIEW_CATEGORIES.map((label, index) => (
        <span key={label}
              className="blog-categories__preview-item"
              data-active={index === 0 ? '' : undefined}>
          {label}
        </span>
      ))}
    </>
  );
}

export default defineComponentSide<ICategoriesSettings>({
  Component() {
    const styler = useStyler();
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return (
      <nav {...styler.part('root')}
           className="blog-categories"
           aria-label="Categories">
        {preview && empty ? <CategoriesPreviewPlaceholder /> : children}
      </nav>
    );
  },
  defaultSettings() {
    return {};
  },
});
