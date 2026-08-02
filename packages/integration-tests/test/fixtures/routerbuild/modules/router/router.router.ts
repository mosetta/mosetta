// Custom app router (convention-with-override): a coder strategy composed BEFORE the
// framework defaults — the file's existence alone replaces the generated default composition.
import {
  defineRouterModule,
  DiRouterStrategy,
  IRouterStrategy,
  respondVerdict,
  TRouterVerdict,
} from '@distrojs/router';
import { ServerActionStrategy } from '@distrojs/server-action/router';
import { PageRenderStrategy } from '@distrojs/server/router';

@DiRouterStrategy()
class TeapotStrategy implements IRouterStrategy {
  readonly orderIndex = 10;

  handle(request: Request): TRouterVerdict | null {
    if (new URL(request.url).pathname !== '/teapot') return null;
    return respondVerdict({ status: 418, body: 'X_CUSTOM_STRATEGY' });
  }
}

export default defineRouterModule({
  services: [TeapotStrategy, ServerActionStrategy, PageRenderStrategy],
});
