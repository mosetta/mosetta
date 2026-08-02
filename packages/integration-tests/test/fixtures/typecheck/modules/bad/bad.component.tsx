import { defineComponentModule } from '@distrojs/react';

// DELIBERATE type error (TS2322) — typecheckGate pins the `distrojs build` gate on it;
// esbuild strips types blindly, so with --no-typecheck the module still builds
const label: number = 'not a number';

export default defineComponentModule({
  Component: () => <b>{label}</b>,
  defaultSettings: () => ({}),
});
