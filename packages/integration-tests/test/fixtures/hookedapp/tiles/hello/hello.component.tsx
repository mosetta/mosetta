import { defineComponentSide } from '@mosetta/react';

export default defineComponentSide({
  defaultSettings: () => ({}),
  Component() {
    return <b>hooked hello</b>;
  },
});
