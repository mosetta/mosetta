// The DEFAULT router composition (what the CLI will generate in stage 3 when an app has no
// router.ts of its own): the framework strategies, nothing else.
import { defineRouterModule } from '@mosetta/router';
import { ServerActionStrategy } from '@mosetta/server-action/router';
import { PageRenderStrategy, SeoStrategy } from '@mosetta/server/router';

export default defineRouterModule({ services: [ServerActionStrategy, PageRenderStrategy, SeoStrategy] });
