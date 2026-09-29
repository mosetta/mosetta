// The DEFAULT router composition (what the CLI will generate in stage 3 when an app has no
// router.ts of its own): the framework strategies, nothing else.
import { defineRouterModule } from '@distrojs/router';
import { ServerActionStrategy } from '@distrojs/server-action/router';
import { PageRenderStrategy, SeoStrategy } from '@distrojs/server/router';

export default defineRouterModule({ services: [ServerActionStrategy, PageRenderStrategy, SeoStrategy] });
