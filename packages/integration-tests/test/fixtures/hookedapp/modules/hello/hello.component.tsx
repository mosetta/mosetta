import { defineComponentModule } from '@mosetta/react';

export default defineComponentModule({
  defaultSettings: () => ({}),
  Component() {
    return <b>hooked hello</b>;
  },
});
