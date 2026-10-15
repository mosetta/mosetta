import {
  DiInject,
  DiServerAction,
  defineServerActionsModule,
  ICreateSchema,
  ISecrets,
  IServerActionPayload,
  SECRETS_TOKEN,
  ServerAction,
} from '@mosetta/server-action/server';
import { peekToken } from './vaultCommon';

// A module that asks the project's secrets for a value by name — what the host grants this module.
@DiServerAction(peekToken)
class PeekAction extends ServerAction<{ name: string }, { value: string | null }> {
  constructor(
    @DiInject(SECRETS_TOKEN)
    private readonly secrets: ISecrets,
  ) {
    super();
  }

  authorize() {
    return true; // a test fixture: anyone
  }

  async action({ input }: IServerActionPayload<{ name: string }>) {
    return { value: await this.secrets.get(input.name) };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ name: builder.string() });
  }
}

export default defineServerActionsModule({ services: [PeekAction] });
