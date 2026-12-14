import type { ReactNode } from 'react';
import { defineComponentSide } from '@mosetta/react';

function CrashTile(): ReactNode {
  throw new Error('simulated guest crash');
}

export default defineComponentSide({
  Component: CrashTile,
  extendsSlot: { target: 'demo.home.banners', order: 20 },
  defaultSettings: () => ({}),
});
