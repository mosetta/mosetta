import { defineComponentSide, useExtensionContext } from '@mosetta/react';
import './banner.styles.css';

function BannerTile() {
  const ctx = useExtensionContext<{ readonly siteName: string }>();
  return (
    <div className="guest-banner"
         data-guest-banner="ok">
      Guest banner for {ctx?.siteName ?? 'unknown'}
    </div>
  );
}

export default defineComponentSide({
  Component: BannerTile,
  extendsSlot: { target: 'demo.home.banners', order: 10 },
  defaultSettings: () => ({}),
});
