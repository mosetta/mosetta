// React renderer for SafeMarkdown AST. Uses only pure React elements (no raw HTML, no auto-imported CSS).
// Consumers import `@mosetta/app-kit/markdown.css` explicitly for NovaContour styles.
import { Fragment, useMemo } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { SafeMarkdown } from './safeMarkdown';
import type { TMarkdownBlock, TMarkdownInline } from './safeMarkdown';

function assertNeverNode(_value: never): null {
  return null;
}

function renderLink(node: Extract<TMarkdownInline, { readonly kind: 'link' }>, key: string): ReactElement {
  const isMailto = node.href.startsWith('mailto:');
  return (
    <a key={key}
       className="nc-md__link"
       href={node.href}
       target={isMailto ? undefined : '_blank'}
       rel="noopener noreferrer">
      {node.label}
    </a>
  );
}

function renderInline(nodes: readonly TMarkdownInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.kind) {
      case 'text':
        return <Fragment key={key}>{node.text}</Fragment>;
      case 'code':
        return <code key={key}
                     className="nc-md__inline-code">{node.text}</code>;
      case 'strong':
        return <strong key={key}>{renderInline(node.children, `${key}-s`)}</strong>;
      case 'em':
        return <em key={key}>{renderInline(node.children, `${key}-e`)}</em>;
      case 'del':
        return <del key={key}>{renderInline(node.children, `${key}-d`)}</del>;
      case 'link':
        return renderLink(node, key);
      case 'break':
        return <br key={key} />;
      default:
        return assertNeverNode(node);
    }
  });
}

function renderHeading(level: 1 | 2 | 3 | 4 | 5 | 6, children: readonly TMarkdownInline[], key: string): ReactElement {
  const content = renderInline(children, `${key}-h`);
  switch (level) {
    case 1: return <h1 key={key}
                       className="nc-md__h1">{content}</h1>;
    case 2: return <h2 key={key}
                       className="nc-md__h2">{content}</h2>;
    case 3: return <h3 key={key}
                       className="nc-md__h3">{content}</h3>;
    case 4: return <h4 key={key}
                       className="nc-md__h4">{content}</h4>;
    case 5: return <h5 key={key}
                       className="nc-md__h5">{content}</h5>;
    case 6: return <h6 key={key}
                       className="nc-md__h6">{content}</h6>;
    default: return assertNeverNode(level)!;
  }
}

function renderList(block: Extract<TMarkdownBlock, { readonly kind: 'list' }>, key: string): ReactElement {
  const items = block.items.map((item, itemIndex) => (
    <li key={`${key}-li-${itemIndex}`}>{renderInline(item, `${key}-li-${itemIndex}`)}</li>
  ));
  if (block.ordered) {
    return (
      <ol key={key}
          className="nc-md__list nc-md__list--ordered">
        {items}
      </ol>
    );
  }
  return (
    <ul key={key}
        className="nc-md__list">
      {items}
    </ul>
  );
}

function renderBlock(block: TMarkdownBlock, index: number): ReactElement | null {
  const key = `b-${index}`;
  switch (block.kind) {
    case 'heading':
      return renderHeading(block.level, block.children, key);
    case 'paragraph':
      return <p key={key}
                className="nc-md__p">{renderInline(block.children, `${key}-p`)}</p>;
    case 'list':
      return renderList(block, key);
    case 'quote':
      return (
        <blockquote key={key}
                    className="nc-md__quote">
          {block.lines.map((line, lineIndex) => (
            <p key={`${key}-q-${lineIndex}`}>{renderInline(line, `${key}-q-${lineIndex}`)}</p>
          ))}
        </blockquote>
      );
    case 'code':
      return (
        <div key={key}
             className="nc-md__code-block">
          {block.language ? <div className="nc-md__code-lang">{block.language}</div> : null}
          <pre className="nc-md__pre"><code>{block.code}</code></pre>
        </div>
      );
    case 'hr':
      return <hr key={key}
                 className="nc-md__hr" />;
    default:
      return assertNeverNode(block);
  }
}

export interface ISafeMarkdownViewProps {
  readonly source: string;
  readonly className?: string;
  readonly testId?: string;
}

/** Renders untrusted Markdown safely into NovaContour-styled React elements with zero raw HTML. */
export function SafeMarkdownView({ source, className, testId }: ISafeMarkdownViewProps): ReactElement {
  const blocks = useMemo(() => SafeMarkdown.parse(source), [source]);
  const fullClass = className ? `nc-md ${className}` : 'nc-md';
  return (
    <div className={fullClass}
         data-test-id={testId}>
      {blocks.map((block, index) => renderBlock(block, index))}
    </div>
  );
}
