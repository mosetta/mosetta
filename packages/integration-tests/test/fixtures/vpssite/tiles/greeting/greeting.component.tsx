import { defineComponentSide, useSettings } from '@mosetta/react';

interface IGreetingSettings {
  readonly text?: string;
}

// A block of the site's own: its words, from its settings.
export default defineComponentSide<IGreetingSettings>({
  Component() {
    const { text } = useSettings<IGreetingSettings>();
    return <p data-test-id="greeting">{text}</p>;
  },
  defaultSettings() {
    return { text: 'hello' };
  },
});
