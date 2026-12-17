import { defineComponentSide, useChildren } from '@mosetta/react';

export default defineComponentSide<{ key: string; fallback: string }>({
  variantSlotSwitch: { settingKey: 'key', defaultBranchKey: 'fallback' },
  defaultSettings() {
    return { key: '@acme/test:hero', fallback: 'A' };
  },
  Component() {
    const a = useChildren({ slot: 'A', max: 'many' });
    const b = useChildren({ slot: 'B', max: 'many' });
    return <>{a}{b}</>;
  },
});
