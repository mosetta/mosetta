import { defineComponentModule } from '@distrojs/react';
import { NOTE } from './note.magic';
import info from './info.txt';

export default defineComponentModule({
  Component: () => <b>{NOTE} {info}</b>,
  defaultSettings: () => ({}),
});
