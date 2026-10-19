import { defineComponentSide } from '@mosetta/react';
import { NOTE } from './note.magic';
import info from './info.txt';

export default defineComponentSide({
  Component: () => <b>{NOTE} {info}</b>,
  defaultSettings: () => ({}),
});
