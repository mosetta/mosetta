import {
  CONTENT_REPOSITORY_TOKEN,
  ContentRepository,
  DevContentTransport,
} from '@mosetta/content';
import {
  DiInject,
  DiServerAction,
  defineServerSide,
  ICreateSchema,
  IServerActionPayload,
  ServerAction,
} from '@mosetta/server-action/server';
import { savePageToken } from './storeCommon';

// Legacy raw repository fixture: the action resolves, but managed writes must be refused.
// A real developer session does not turn transport registration into Root mutation authority.
@DiServerAction(savePageToken)
class SavePageAction extends ServerAction<{ name: string; page?: unknown }, { saved: boolean; draftId: string }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN)
    private readonly content: ContentRepository,
  ) {
    super();
  }

  authorize() {
    return true; // a test fixture: anyone
  }

  async action({ input }: IServerActionPayload<{ name: string; page?: unknown }>) {
    const draftId = await this.content.create('pages', input.name, input.page, 'common');
    return { saved: true, draftId };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      name: builder.string(),
      page: builder.any(),
    });
  }
}

// Registering the legacy transport supplies an API, not permission to bypass typed Root commands.
export default defineServerSide({ services: [SavePageAction, ContentRepository, DevContentTransport] });
