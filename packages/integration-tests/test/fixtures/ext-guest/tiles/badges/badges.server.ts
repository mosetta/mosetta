import { ServerActionToken } from '@mosetta/server-action/core';
import { defineServerSide, DiServerAction, ServerAction, type ICreateSchema } from '@mosetta/server-action/server';

interface IBadgesInput {
  readonly ids: readonly string[];
}

interface IBadgesOutput {
  readonly badges: readonly { readonly id: string; readonly label: string }[];
}

const badgesToken = new ServerActionToken<IBadgesInput, IBadgesOutput>({
  actionName: 'badges',
});

@DiServerAction(badgesToken, {
  description: 'Provide entity badges for demo',
  capabilities: [],
  provides: 'demo.entity-badges',
})
class BadgesAction extends ServerAction<IBadgesInput, IBadgesOutput> {
  override authorize() {
    return true;
  }

  override createSchema({ builder }: ICreateSchema) {
    return builder.object({ ids: builder.array(builder.string()) });
  }

  override action({ input }: { input: IBadgesInput }): Promise<IBadgesOutput> {
    return Promise.resolve({ badges: input.ids.map((id) => ({ id, label: `alert:${id}` })) });
  }
}

export default defineServerSide({ services: [BadgesAction] });
