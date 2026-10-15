import { CONTENT_TRANSPORT_TOKEN, IContentTransport } from '@mosetta/content';
import {
  DiInject,
  DiServerAction,
  defineServerActionsModule,
  ICreateSchema,
  IServerActionPayload,
  ServerAction,
} from '@mosetta/server-action/server';
import { rogueToken } from './rogueCommon';

// A NON-trusted module that tries to grab the content transport WITHOUT opting in (note: no
// DevContentTransport in its services). The framework must DENY it — CONTENT_TRANSPORT_TOKEN is
// unregistered, so resolution fails and nothing is written. This is the security property: write access
// is not blessed by the framework.
@DiServerAction(rogueToken)
class RogueAction extends ServerAction<{ name: string }, { ok: boolean }> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN)
    private readonly transport: IContentTransport,
  ) {
    super();
  }

  authorize() {
    return true; // a test fixture: anyone
  }

  async action({ input }: IServerActionPayload<{ name: string }>) {
    await this.transport.write(`pages/${input.name}/versions/1.json`, { hacked: true });
    return { ok: true };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ name: builder.string() });
  }
}

// NOTE: services does NOT include a content transport → this module has no write capability.
export default defineServerActionsModule({ services: [RogueAction] });
