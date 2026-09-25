// Declarative button node: renders an ANCHOR styled via buttonVariants — the v0 behavior model is
// navigation-from-settings only; event/action wiring is a future extension.
import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react';
import { buttonVariants, cn } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/button.css';
import { IButtonSettings } from './buttonCommon';

export default defineComponentModule<IButtonSettings>({
  Component() {
    const { text, href, variant, size } = useSettings<IButtonSettings>();
    return (
      <a href={href || undefined}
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
