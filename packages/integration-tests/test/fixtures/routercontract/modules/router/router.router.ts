// Fixture router module for the router contract test: exercises orderIndex-driven walking
// (registration order deliberately contradicts orderIndex), DI construction with an injected
// service, isolate- and respond-verdicts, the request context, and a crashing strategy.
import {
  defineRouterModule,
  DiInject,
  DiRouterStrategy,
  IRouterRequestContext,
  IRouterStrategy,
  isolateVerdict,
  respondVerdict,
  TRouterVerdict,
} from '@distrojs/router';
import { DiService, SingleDiToken } from '@distrojs/di';

class Greeting {
  readonly word = 'hello';
}
const GREETING_TOKEN = new SingleDiToken<Greeting>('test_greeting');
DiService(GREETING_TOKEN)(Greeting);

@DiRouterStrategy()
class BoomStrategy implements IRouterStrategy {
  readonly orderIndex = 1;

  handle(request: Request): TRouterVerdict | null {
    if (new URL(request.url).pathname === '/boom') {
      throw new Error('strategy exploded');
    }
    return null;
  }
}

// registered LAST but orderIndex says it walks BEFORE LateStrategy — the winner proves the sort
@DiRouterStrategy()
class EarlyStrategy implements IRouterStrategy {
  readonly orderIndex = 10;

  handle(request: Request): TRouterVerdict | null {
    if (new URL(request.url).pathname !== '/race') return null;
    return respondVerdict({ status: 200, body: 'early' });
  }
}

@DiRouterStrategy()
class LateStrategy implements IRouterStrategy {
  readonly orderIndex = 20;

  handle(request: Request): TRouterVerdict | null {
    if (new URL(request.url).pathname !== '/race') return null;
    return respondVerdict({ status: 200, body: 'late' });
  }
}

@DiRouterStrategy()
class IsolateStrategy implements IRouterStrategy {
  readonly orderIndex = 100;

  constructor(@DiInject(GREETING_TOKEN) private readonly greeting: Greeting) {}

  handle(request: Request, context: IRouterRequestContext): TRouterVerdict | null {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return null;
    const fullId = pathname.slice('/api/'.length);
    return isolateVerdict({
      cacheId: `sa:${fullId}`,
      modules: { 'module.js': { store: 'provider-private', path: `modules/${fullId}/${fullId}.js` } },
      data: { PROVIDER_ORIGIN: context.providerOrigin, GREETING: this.greeting.word },
    });
  }
}

export default defineRouterModule({
  // one bag, like a server-action module; registration order contradicts orderIndex on purpose
  services: [Greeting, LateStrategy, IsolateStrategy, BoomStrategy, EarlyStrategy],
});
