import { GREETING } from './greetCommon';

// Minimal server-action module shape (framework-agnostic, for the build-MECHANISM test): exports `module`
// with `services` — exactly what the Worker-Loader glue imports. The real
// @distrojs/server-action wiring (defineServerActionsModule, DI, Zod) lands in a later stage.
export default {
  services: [
    { name: 'greet', run: (input: string) => ({ [GREETING]: input }) },
  ],
};
