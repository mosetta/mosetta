// THE PLAN of the first version, drawn (ADR-0084 §5): every page of the site the person wants, as an
// outline of its sections, in a row that slides left and right — under the interview, the width of
// the page, an arrow on either side of it. What is built now is drawn whole and
// bright — a hero, a catalog, a footer in their own shapes; what waits is dashed, with why it waits.
// Nothing here is the site: the outlines are drawn from the plan alone, before the site exists.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { IPlan, IPlanPage, IPlanSection } from './interview';
import type { TText } from './startText';
import './planView.css';

/** bars of a line's length, in percent — a paragraph's outline */
const Lines = ({ widths }: { widths: readonly number[] }) => (
  <span className="pl-lines">
    {widths.map((width, i) => <span key={i}
                                    className="pl-line"
                                    style={{ width: `${width}%` }} />)}
  </span>
);

const Cells = ({ count, children }: { count: number; children: (i: number) => ReactNode }) => (
  <span className={`pl-cells pl-cells--${count}`}>
    {Array.from({ length: count }, (_, i) => <span key={i}
                                                   className="pl-cell">{children(i)}</span>)}
  </span>
);

/** a section's shape, by what it is */
function Shape({ kind }: { kind: string }) {
  switch (kind) {
    case 'header':
      return <span className="pl-row"><span className="pl-dot" /><span className="pl-grow" /><Lines widths={[14, 14, 14]} /></span>;
    case 'hero':
      return <span className="pl-hero"><span className="pl-bar pl-bar--big" /><Lines widths={[80, 60]} /><span className="pl-pill" /></span>;
    case 'features':
      return <Cells count={3}>{() => <><span className="pl-dot" /><Lines widths={[90, 70]} /></>}</Cells>;
    case 'gallery':
      return <Cells count={3}>{() => <span className="pl-picture" />}</Cells>;
    case 'catalog':
      return <Cells count={4}>{() => <><span className="pl-picture" /><Lines widths={[80]} /><span className="pl-chip" /></>}</Cells>;
    case 'product':
      return <span className="pl-split"><span className="pl-picture pl-picture--tall" /><span className="pl-stack"><span className="pl-bar" /><Lines widths={[90, 80, 60]} /><span className="pl-pill" /></span></span>;
    case 'articles':
      return <span className="pl-stack">{[0, 1, 2].map((i) => <span key={i}
                                                                    className="pl-row"><span className="pl-thumb" /><Lines widths={[70, 50]} /></span>)}</span>;
    case 'article':
      return <span className="pl-stack"><span className="pl-bar" /><Lines widths={[95, 90, 92, 60]} /></span>;
    case 'pricing':
      return <Cells count={3}>{() => <><span className="pl-bar" /><Lines widths={[70, 70, 70]} /><span className="pl-pill" /></>}</Cells>;
    case 'testimonials':
      return <Cells count={2}>{() => <><Lines widths={[90, 80]} /><span className="pl-row"><span className="pl-dot" /><Lines widths={[40]} /></span></>}</Cells>;
    case 'faq':
      return <span className="pl-stack">{[0, 1, 2].map((i) => <span key={i}
                                                                    className="pl-row pl-row--rule"><Lines widths={[70]} /><span className="pl-chevron" /></span>)}</span>;
    case 'contact':
    case 'form':
      return <span className="pl-stack"><span className="pl-field" /><span className="pl-field" /><span className="pl-field pl-field--tall" /><span className="pl-pill" /></span>;
    case 'map':
      return <span className="pl-map"><span className="pl-pin" /></span>;
    case 'cart':
      return <span className="pl-stack">{[0, 1].map((i) => <span key={i}
                                                                 className="pl-row pl-row--rule"><span className="pl-thumb" /><Lines widths={[60]} /><span className="pl-chip" /></span>)}<span className="pl-row"><span className="pl-grow" /><span className="pl-pill" /></span></span>;
    case 'checkout':
      return <span className="pl-split"><span className="pl-stack"><span className="pl-field" /><span className="pl-field" /><span className="pl-field" /></span><span className="pl-stack"><Lines widths={[80, 80, 50]} /><span className="pl-pill" /></span></span>;
    case 'account':
      return <span className="pl-row"><span className="pl-avatar" /><Lines widths={[50, 30]} /></span>;
    case 'footer':
      return <Cells count={3}>{() => <Lines widths={[60, 80, 70]} />}</Cells>;
    case 'text':
    default:
      return <Lines widths={[95, 90, 70]} />;
  }
}

function Section({ section, pageNow }: { section: IPlanSection; pageNow: boolean }) {
  const now = pageNow && section.now;
  return (
    <span className={`pl-section pl-section--${section.kind}${now ? '' : ' pl-section--later'}`}
          title={section.title}>
      <Shape kind={section.kind} />
      <span className="pl-section__name">{section.title}</span>
    </span>
  );
}

function Page({ page, text }: { page: IPlanPage; text: TText }) {
  return (
    <article className={`pl-page${page.now ? ' pl-page--now' : ' pl-page--later'}`}
             data-test-id="plan-page"
             data-now={page.now || undefined}>
      <header className="pl-page__head">
        <span className="pl-page__title">{page.title}</span>
        <span className={`pl-badge${page.now ? '' : ' pl-badge--later'}`}>{page.now ? text.planNow : text.planLater}</span>
      </header>
      <span className="pl-page__path">{page.path}</span>
      <div className="pl-page__body">
        {page.sections.map((section, i) => <Section key={i}
                                                    section={section}
                                                    pageNow={page.now} />)}
      </div>
      {page.why ? <p className="pl-page__why">{page.why}</p> : null}
    </article>
  );
}

export interface IPlanViewProps {
  readonly plan: IPlan;
  readonly text: TText;
}

/** the pages in a row that slides; arrows and dots for those without a trackpad */
export function PlanPages({ plan, text }: IPlanViewProps) {
  const row = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  useEffect(() => {
    const strip = row.current;
    if (!strip) return undefined;
    const onScroll = (): void => {
      const card = strip.firstElementChild as HTMLElement | null;
      const step = card ? card.offsetWidth + 18 : 1;
      setAt(Math.round(strip.scrollLeft / step));
    };
    strip.addEventListener('scroll', onScroll, { passive: true });
    return () => strip.removeEventListener('scroll', onScroll);
  }, []);
  const go = (to: number): void => {
    const strip = row.current;
    const card = strip?.children[Math.max(0, Math.min(plan.pages.length - 1, to))] as HTMLElement | undefined;
    if (strip && card) strip.scrollTo({ left: card.offsetLeft - strip.offsetLeft, behavior: 'smooth' });
  };
  const now = plan.pages.filter((p) => p.now).length;
  return (
    <div className="pl"
         data-test-id="plan">
      <div className="pl-viewport">
        <button type="button"
                className="pl-arrow pl-arrow--prev"
                aria-label={text.planPrevious}
                disabled={at <= 0}
                onClick={() => go(at - 1)}>‹</button>
        <div className="pl-strip"
             ref={row}>
          {plan.pages.map((page) => <Page key={page.path}
                                          page={page}
                                          text={text} />)}
        </div>
        <button type="button"
                className="pl-arrow pl-arrow--next"
                aria-label={text.planNext}
                disabled={at >= plan.pages.length - 1}
                onClick={() => go(at + 1)}>›</button>
      </div>
      <div className="pl-nav">
        <span className="pl-dots">
          {plan.pages.map((page, i) => <button key={page.path}
                                               type="button"
                                               className={`pl-dots__dot${i === at ? ' pl-dots__dot--on' : ''}${page.now ? '' : ' pl-dots__dot--later'}`}
                                               aria-label={page.title}
                                               onClick={() => go(i)} />)}
        </span>
        <span className="pl-count">{text.planCount(now, plan.pages.length - now)}</span>
      </div>
    </div>
  );
}
