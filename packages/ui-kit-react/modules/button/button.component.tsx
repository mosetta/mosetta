// Declarative button node: renders an ANCHOR styled via buttonVariants — the v0 behavior model is
// navigation-from-settings only; event/action wiring is a future extension.
import { defineComponentModule, Link, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { buttonVariants, cn } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/button.css';
import { IButtonSettings } from './buttonCommon';

export default defineComponentModule<IButtonSettings>({
  Component() {
    const styler = useStyler();
    const { text, href, variant, size } = useSettings<IButtonSettings>();
    const className = cn('dui-root', buttonVariants({ variant, size }));
    // a button with an address moves in place (ADR-0051); one without stays an anchor without one
    if (!href) {
      return (
        <a {...styler.part('root')}
           className={className}>
          {text}
        </a>
      );
    }
    return (
      <Link {...styler.part('root')}
            href={href}
            className={className}>
        {text}
      </Link>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return { text: 'Button', href: '', variant: 'default', size: 'default' };
  },
});
