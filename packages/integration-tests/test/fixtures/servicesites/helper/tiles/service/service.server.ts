import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { installToken } from './serviceCommon';
import type { IInstallAsked } from './serviceCommon';

// The palette offers itself as a service: its host asks this action whether a site may take it.
// Anybody but mallory may.
@DiServerAction(installToken)
class InstallAction extends ServerAction<IInstallAsked, { ok: boolean; message?: string }> {
  authorize({ caller }: IServerActionAccess<IInstallAsked>) {
    return caller?.via === 'service-install';
  }

  action({ input }: IServerActionPayload<IInstallAsked>) {
    if (input.person?.login === 'mallory') return Promise.resolve({ ok: false, message: 'not for mallory' });
    return Promise.resolve({ ok: true });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      consumer: builder.string(),
      version: builder.string(),
      grant: builder.array(builder.string()),
      person: builder.object({ id: builder.string(), via: builder.string(), login: builder.string() }).optional(),
    });
  }
}

export default defineServerSide({ services: [InstallAction] });
