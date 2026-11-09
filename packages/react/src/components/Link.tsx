/**
 * @doc Link
 *
 * An ordinary `<a href>` whose plain left click asks the client router to move in place instead of
 * loading a document; a click the browser should keep — a modifier key, a middle button, a
 * `target`, a `download` — stays the browser's. Where the router is inert (the server, a preview,
 * a hosted mount) or does not take the address (another origin), the browser does what it always
 * does. The same markup everywhere, so hydration never disagrees. The address is taken as given:
 * resolve a path of the site (language, query) with {@link useHref|useHref} first. `replace`
 * replaces the history entry, `scroll` (default true) scrolls to the top once there, `newTab`
 * opens a plain link in a new tab.
 */

import { forwardRef, type AnchorHTMLAttributes, type MouseEvent } from 'react';
import { useRouter } from '../hooks/useRouter';

export interface ILinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  /** the address, as the anchor would carry it (a block resolves a site path with useHref first) */
  readonly href: string;
  /** replace the current history entry instead of adding one */
  readonly replace?: boolean;
  /** scroll to the top once there (default true) */
  readonly scroll?: boolean;
  /** open in a new tab — a plain link then, the router has no say */
  readonly newTab?: boolean;
}

/** a click the browser should keep: a modifier, another button, a target, a download */
function browsersOwn(event: MouseEvent<HTMLAnchorElement>, anchor: HTMLAnchorElement): boolean {
  return event.defaultPrevented
    || event.button !== 0
    || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
    || (anchor.target !== '' && anchor.target !== '_self')
    || anchor.hasAttribute('download');
}

/**
 * A link that moves IN PLACE (ADR-0051): an ordinary `<a href>` whose plain left click asks the
 * client router to move instead of loading a document. Where the router is inert (the server, a
 * preview, a hosted mount) or does not take the address (another origin), the browser does what
 * it always does. The same markup everywhere, so hydration never disagrees. The address is taken
 * as given: a block resolves a path of the site (language, query) with `useHref` before.
 */
export const Link = forwardRef<HTMLAnchorElement, ILinkProps>(function Link(
  { href, replace, scroll, newTab, onClick, children, ...rest },
  ref,
) {
  const router = useRouter();
  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(event);
    if (!router.active || newTab || browsersOwn(event, event.currentTarget)) return;
    const address = event.currentTarget.href;
    event.preventDefault();
    void router.navigate(address, { replace, scroll }).then((taken) => {
      if (!taken && typeof window !== 'undefined') window.location.assign(address);
    });
  };
  return (
    <a ref={ref}
       href={href}
       onClick={handleClick}
       {...(newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
       {...rest}>
      {children}
    </a>
  );
});
