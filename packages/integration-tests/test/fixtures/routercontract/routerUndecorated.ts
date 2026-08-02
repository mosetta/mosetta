// Negative fixture: a service class WITHOUT any DI decorator — registerServices must fail
// loudly (500), not walk past it silently.
import { defineRouterModule, IRouterStrategy, TRouterVerdict } from '@distrojs/router';

class NakedStrategy implements IRouterStrategy {
  readonly orderIndex = 1;

  handle(): TRouterVerdict | null {
    return null;
  }
}

export default defineRouterModule({ services: [NakedStrategy] });
