// The list of articles. The block renders ONLY what the server put into its settings: the route
// strategy fills `entries` from the route table and the pages' metadata before every render,
// so a public page makes no request of its own (it may be served through a foreign proxy).
import { defineComponentModule } from '@distrojs/react';
import { useIsPreviewMode, useSettings } from '@distrojs/react';
import { IArticleListSettings } from './articleListCommon';
import './articleList.styles.css';

const formatDate = (iso: string): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
};

export default defineComponentModule<IArticleListSettings>({
  Component() {
    const { entries = [], prefix } = useSettings<IArticleListSettings>();
    const preview = useIsPreviewMode();
    if (!entries.length) {
      // nothing published yet: the author sees a hint in the preview, a visitor sees nothing
      return preview ? <div className="blog-list blog-list--empty">No published articles under {prefix} yet</div> : null;
    }
    return (
      <ul className="blog-list">
        {entries.map((e) => (
          <li key={e.name}
              className="blog-list__item">
            {e.image ? <a href={e.pattern}
                          className="blog-list__cover"><img src={e.image}
                                                            alt=""
                                                            loading="lazy" /></a> : null}
            <div className="blog-list__body">
              <a href={e.pattern}
                 className="blog-list__title">{e.title}</a>
              {e.date ? <time className="blog-list__date"
                              dateTime={e.date}>{formatDate(e.date)}</time> : null}
              {e.description ? <p className="blog-list__description">{e.description}</p> : null}
            </div>
          </li>
        ))}
      </ul>
    );
  },
  defaultSettings() {
    return { prefix: '/blog/', limit: 50 };
  },
});
