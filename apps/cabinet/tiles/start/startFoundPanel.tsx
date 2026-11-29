import type { ReactElement } from 'react';
import type { IFacts } from './interview';
import type { TText } from './startText';

export type TAsyncLoad<T>
  = | { state: 'idle' }
    | { state: 'loading' }
    | { state: 'ready'; value: T }
    | { state: 'failed'; message: string };

function hostOfAddress(address: string): string {
  try {
    return new URL(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`).host;
  } catch {
    // safe: unparseable address drafts display the raw string as the host label
    return address;
  }
}

function FoundScreenshot({ picture, host, text }: {
  picture: TAsyncLoad<string>;
  host: string;
  text: TText;
}): ReactElement {
  return (
    <div className="iv-found__shot">
      {picture.state === 'ready'
        ? <img src={picture.value}
               alt={text.firstScreen(host)} />
        : (
          <span className={`iv-found__ghost${picture.state === 'loading' ? ' iv-found__ghost--busy' : ''}`}>
            {picture.state === 'failed' ? text.noPicture : text.opening(host)}
          </span>
        )}
    </div>
  );
}

function summarizeMotion(facts: IFacts, text: TText): string {
  return [
    facts.animations ? text.animations(facts.animations) : null,
    facts.canvases ? text.drawn : null,
    facts.videos ? text.videos(facts.videos) : null,
  ].filter(Boolean).join(', ');
}

function summarizeBuiltWith(facts: IFacts, text: TText): string {
  return [facts.platform, facts.host ? text.on(facts.host) : null].filter(Boolean).join(' ');
}

function FoundFactsList({ facts, host, text }: { facts: IFacts; host: string; text: TText }): ReactElement {
  const pages = Math.max(facts.sitemapPages ?? 0, facts.pages.length);
  const motion = summarizeMotion(facts, text);
  const builtWith = summarizeBuiltWith(facts, text);
  const articles = facts.wordpressApi ? text.wordpress : facts.feeds.length ? text.feed : '';

  return (
    <>
      <p className="iv-found__title">{facts.title ?? host}</p>
      <dl className="iv-found__list">
        {builtWith ? <><dt>{text.builtWith}</dt><dd>{builtWith}</dd></> : null}
        {pages ? <><dt>{text.pages}</dt><dd>{text.pageCount(pages)}</dd></> : null}
        {facts.fonts.length ? <><dt>{text.typefaces}</dt><dd>{facts.fonts.slice(0, 3).join(', ')}</dd></> : null}
        {facts.colors.length ? (
          <>
            <dt>{text.colours}</dt>
            <dd className="iv-found__swatches">
              {facts.colors.slice(0, 6).map((c) => (
                <span key={c}
                      className="iv-found__swatch"
                      title={c}
                      style={{ background: c }} />
              ))}
            </dd>
          </>
        ) : null}
        {motion ? <><dt>{text.motion}</dt><dd>{motion}</dd></> : null}
        {articles ? <><dt>{text.articles}</dt><dd>{articles}</dd></> : null}
        {facts.github.length ? <><dt>{text.code}</dt><dd>{facts.github[0].replace('https://github.com/', '')}</dd></> : null}
      </dl>
    </>
  );
}

/** Displays scouted site facts and screenshot alongside the onboarding interview as they arrive. */
export function FoundPanel({ address, facts, picture, text }: {
  address: string;
  facts: TAsyncLoad<IFacts>;
  picture: TAsyncLoad<string>;
  text: TText;
}): ReactElement {
  const host = hostOfAddress(address);
  return (
    <aside className="iv-found"
           data-test-id="interview-found"
           aria-live="polite">
      <FoundScreenshot picture={picture}
                       host={host}
                       text={text} />
      <div className="iv-found__facts">
        {facts.state === 'loading' || facts.state === 'idle' ? <p className="iv-found__quiet">{text.reading(host)}</p> : null}
        {facts.state === 'failed' ? <p className="iv-found__quiet">{text.unreadable(host, facts.message)}</p> : null}
        {facts.state === 'ready' ? <FoundFactsList facts={facts.value}
                                                   host={host}
                                                   text={text} /> : null}
      </div>
    </aside>
  );
}
