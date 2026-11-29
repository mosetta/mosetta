// A SEARCH FIELD: the input the caller gives, with a magnifying glass in its left corner — the
// one sign every search box wears (the pages, the blocks, the reference values). The wrapper
// takes the input's place in the layout; the input keeps its own class and gets the room for
// the glass from the shared stylesheet.
import type { ReactElement, ReactNode } from 'react';
import './searchField.css';

const GlassIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <circle cx="7"
            cy="7"
            r="4.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5" />
    <path d="M10.2 10.2L13.5 13.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round" />
  </svg>
);

export function SearchField({ children, className }: { children: ReactNode; className?: string }): ReactElement {
  return (
    <span className={`search-field${className ? ` ${className}` : ''}`}>
      <span className="search-field__glass">{GlassIcon}</span>
      {children}
    </span>
  );
}
