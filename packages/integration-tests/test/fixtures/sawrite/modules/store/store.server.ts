import {
  CONTENT_REPOSITORY_TOKEN,
  ContentRepository,
  DevContentTransport,
} from '@mosetta/content';
import {
  DiInject,
  DiServerAction,
  defineServerActionsModule,
  ICreateSchema,
  IServerActionPayload,
  ServerAction,
} from '@mosetta/server-action/server';
import { savePageToken } from './storeCommon';

// Writes a page into the source folder — the isolate has no disk, so the content repository delegates
// to the provider over the injected transport (revisioned layout on the provider side).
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
    const draftId = await this.content.create('pages', input.name, input.page);
    return { saved: true, draftId };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      name: builder.string(),
      page: builder.any(),
    });
  }
}

// This module (editor stand-in) OPTS IN to write access by including DevContentTransport in its services —
// the framework grants nothing by default; an ordinary module without this line has no content transport.
export default defineServerActionsModule({ services: [SavePageAction, ContentRepository, DevContentTransport] });
