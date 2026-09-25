// Card node: title/description from settings; tree children fill the NAMED slots
// 'default' (content) and 'footer' — the named-slots proof.
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/card.css';
import { ICardSettings } from './cardCommon';

export default defineComponentModule<ICardSettings>({
  Component() {
    const { title, description } = useSettings<ICardSettings>();
    const content = useChildren({ max: 'many' });
    const footer = useChildren({ slot: 'footer', max: 'many' });
    return (
      <Card className="dui-root">
        {(title || description) ? (
          <CardHeader>
            {title ? <CardTitle>{title}</CardTitle> : null}
            {description ? <CardDescription>{description}</CardDescription> : null}
          </CardHeader>
        ) : null}
        <CardContent>{content}</CardContent>
        {footer.length ? <CardFooter>{footer}</CardFooter> : null}
      </Card>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['title', 'description'],
  defaultSettings() {
    return { title: 'Card', description: 'A short description under the title.' };
  },
});
