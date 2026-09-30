// Declarative button node: renders an ANCHOR styled via buttonVariants — the v0 behavior model is
// navigation-from-settings only; event/action wiring is a future extension.
import { defineComponentModule, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { buttonVariants, cn } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/button.css';
import { IButtonSettings } from './buttonCommon';

export default defineComponentModule<IButtonSettings>({
  Component() {
    const styler = useStyler();
    const { text, href, variant, size } = useSettings<IButtonSettings>();
    return (
      <a {...styler.part('root')}
         href={href || undefined}
         className={cn('dui-root', buttonVariants({ variant, size }))}>
        {text}
      </a>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['text'],
  defaultSettings() {
    return { text: 'Button', href: '', variant: 'default', size: 'default' };
  },
});
