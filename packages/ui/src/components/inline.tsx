// The react half of the inline grammar: parsed nodes → elements. Bold, italic and code are
// plain tags; a link is honoured only when its target is safe, otherwise its text stays text.
import { Fragment, type ReactElement, type ReactNode } from 'react';
import { Errors } from '@mosetta/core';
import { InlineMarkup, type TInlineNode } from '../inline';

function renderNodes(nodes: readonly TInlineNode[], keyBase: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyBase}${index}`;
    switch (node.kind) {
      case 'text':
        return <Fragment key={key}>{node.text}</Fragment>;
      case 'code':
        return (
          <code key={key}
                className="dui:rounded dui:bg-muted dui:px-1 dui:font-mono dui:text-[0.9em]">
            {node.text}
          </code>
        );
      case 'bold':
        return (
          <strong key={key}
                  className="dui:font-semibold">
            {renderNodes(node.children, `${key}.`)}
          </strong>
        );
      case 'italic':
        return <em key={key}>{renderNodes(node.children, `${key}.`)}</em>;
      case 'link':
        return InlineMarkup.isSafeHref(node.href)
          ? (
            <a key={key}
               className="dui-inline-link dui:underline dui:underline-offset-2"
               href={node.href}>
              {renderNodes(node.children, `${key}.`)}
            </a>
          )
          : <Fragment key={key}>{renderNodes(node.children, `${key}.`)}</Fragment>;
      default:
        return Errors.assertNever(node, 'Inline');
    }
  });
}

/** a string setting with inline markup, rendered — what Text, Heading and list items show */
export function Inline({ text }: { readonly text: string }): ReactElement {
  return <>{renderNodes(InlineMarkup.parse(text), '')}</>;
}
