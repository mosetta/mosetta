import { defineComponentSide, ExtensionSlot } from '@mosetta/react';

function HomeTile() {
  return (
    <section data-host-alive="yes">
      <h1>Managed Host Page</h1>
      <ExtensionSlot name="demo.home.banners"
                     context={{ siteName: 'Acme Corp' }} />
    </section>
  );
}

export default defineComponentSide({
  Component: HomeTile,
  definesSlots: ['demo.home.banners'],
  defaultSettings: () => ({}),
});
