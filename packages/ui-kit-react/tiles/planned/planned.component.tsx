/**
 * @doc Planned part
 *
 * A stand-in for a part of the site still to be built — a cart, a checkout, a reviews section —
 * so the site is whole in its structure and its gaps stay in sight. Editors see a construction-tape
 * box saying what will be here and what it waits for; visitors see a quiet "Coming soon" with the
 * title alone. It can stand for a part of a page or for a whole page. The title may be a
 * translation reference; it holds no other blocks and needs no theme.
 */

/**
 * @topic Two views
 *
 * The server renders the visitors' view — "Coming soon" and the title — for everybody alike; in
 * the editor's canvas and in previews the block turns to the construction tape once the page is up
 * in the browser, with the label, the title and the note. The `note` is for the site's editors and
 * is not rendered for visitors. Size `page` makes either view fill most of the window's height, so
 * a page that is nothing but this block does not look broken.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the whole box in either view: its padding, background and height. The tape's
 * own colours are fixed.
 */

// A part of the site PLANNED FOR LATER: what moving a site in left out on purpose (a cart, a checkout
// — what the platform cannot build yet, or what the first build had no room for) stands here, so
// the site is whole in its structure and its holes are in sight. Its editors (the workbench, a
// preview) see a construction-tape box: what will be here and what it waits for. A visitor sees a
// quiet "coming soon" with its title, never the tape nor the note. The server renders the visitor's
// view (it knows of no preview); a preview turns to the tape once the page is up.
import { useEffect, useState } from 'react';
import { defineComponentSide, useIsPreviewMode, useSettings, useStyler } from '@mosetta/react';
import { IPlannedSettings } from './plannedCommon';
import './planned.styles.css';

export default defineComponentSide<IPlannedSettings>({
  Component() {
    const styler = useStyler();
    const { title, note, size } = useSettings<IPlannedSettings>();
    const previewing = useIsPreviewMode();
    // the first render is the server's — the same for everybody; the tape comes after it
    const [tape, setTape] = useState(false);
    useEffect(() => setTape(previewing), [previewing]);
    const kind = size === 'page' ? 'ui-planned--page' : 'ui-planned--section';
    if (!tape) {
      return (
        <div {...styler.part('root')}
             className={`ui-planned ${kind}`}
             data-planned="soon">
          <span className="ui-planned__soon">Coming soon</span>
          {title ? <span className="ui-planned__title">{title}</span> : null}
        </div>
      );
    }
    return (
      <div {...styler.part('root')}
           className={`ui-planned ui-planned--tape ${kind}`}
           data-planned="tape">
        <div className="ui-planned__board">
          <span className="ui-planned__label">To be built later</span>
          {title ? <span className="ui-planned__title">{title}</span> : null}
          {note ? <span className="ui-planned__note">{note}</span> : null}
        </div>
      </div>
    );
  },
  bindable: { title: 'text' },
  defaultSettings() {
    return { title: '', note: '', size: 'section' };
  },
});
