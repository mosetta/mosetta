// Card node: title/description from settings; tree children fill the NAMED slots
// 'default' (content) and 'footer' — the named-slots proof.
import { defineComponentModule, useStyler } from '@mosetta/react';
import { useChildren, useSettings } from '@mosetta/react';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/card.css';
import { ICardSettings } from './cardCommon';

export default defineComponentModule<ICardSettings>({
  Component() {
    const styler = useStyler();
    const { title, description } = useSettings<ICardSettings>();
    const content = useChildren({ max: 'many' });
    const footer = useChildren({ slot: 'footer', max: 'many' });
    return (
      <Card {...styler.part('root')}
            className="dui-root">
        {(title || description) ? (
          <CardHeader {...styler.part('header')}>
            {title ? <CardTitle {...styler.part('title')}>{title}</CardTitle> : null}
            {description ? <CardDescription {...styler.part('description')}>{description}</CardDescription> : null}
          </CardHeader>
        ) : null}
        <CardContent {...styler.part('content')}>{content}</CardContent>
        {footer.length ? <CardFooter {...styler.part('footer')}>{footer}</CardFooter> : null}
      </Card>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { title: 'text', description: 'text' },
  defaultSettings() {
    return { title: 'Card', description: 'A short description under the title.' };
  },
});
