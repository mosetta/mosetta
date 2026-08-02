import { defineComponentModule } from '@distrojs/react';

export default defineComponentModule({
  defaultSettings: () => ({}),
  Component() {
    return <b>hooked hello</b>;
  },
});
