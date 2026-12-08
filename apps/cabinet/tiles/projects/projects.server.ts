// Cabinet actions receive typed Root operations. Identity and provisioning remain on the host.
import { Errors } from '@mosetta/core';
import { defineServerSide, DiInject, DiServerAction, PLATFORM_TOKEN, PlatformControlError, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IPlatformOperations, IServerActionPayload } from '@mosetta/server-action/server';
import { createSiteToken, myAccountToken, removeSiteToken } from './projectsCommon';
import type { TCreateSite, TMyAccount, TRemoveSite } from './projectsCommon';

const problem = (error: unknown): { readonly ok: false; readonly code: string; readonly message: string } => {
  const err = Errors.toError(error);
  return {
    ok: false,
    code: err instanceof PlatformControlError ? err.code : 'PLATFORM_UNAVAILABLE',
    message: 'The platform operation could not be completed.',
  };
};

/** @action-case cabinet.projects.my-account [auth,validation,happy,error,e2e] — Load signed-in person sites, quota, and available distributions */
@DiServerAction(myAccountToken, { description: 'The signed-in person’s sites and project quota' })
class MyAccountAction extends ServerAction<{}, TMyAccount> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  async action(): Promise<TMyAccount> {
    if (!this.platform) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'Sign in to see your sites.' };
    try {
      return { ok: true, account: await this.platform.account() };
    } catch (caught) {
      const err = Errors.toError(caught);
      return {
        ok: false,
        code: err instanceof PlatformControlError && err.code === 'SIGN_IN_REQUIRED' ? 'SIGN_IN_REQUIRED' : 'REGISTRY_FAILED',
        message: 'The account could not be loaded.',
      };
    }
  }
}

/** @action-case cabinet.projects.create-site [auth,validation,happy,error,e2e] — Provision a new site with idempotent requestId and subdomain */
@DiServerAction(createSiteToken, { description: 'Create a site with a stable creation attempt' })
class CreateSiteAction extends ServerAction<{ requestId: string; subdomain: string }, TCreateSite> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ requestId: builder.string().uuid(), subdomain: builder.string().min(1).max(64) }).strict();
  }

  async action({ input }: IServerActionPayload<{ requestId: string; subdomain: string }>): Promise<TCreateSite> {
    if (!this.platform) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'Sign in to create a site.' };
    try {
      return { ok: true, ...await this.platform.create(input.requestId, input.subdomain) };
    } catch (caught) {
      return problem(Errors.toError(caught));
    }
  }
}

/** @action-case cabinet.projects.remove-site [auth,validation,happy,error,e2e] — Remove an owned site after confirming its address */
@DiServerAction(removeSiteToken, { description: 'Remove a site after confirming its address' })
class RemoveSiteAction extends ServerAction<{ id: string; confirm: string }, TRemoveSite> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().min(1).max(512), confirm: builder.string().max(64) }).strict();
  }

  async action({ input }: IServerActionPayload<{ id: string; confirm: string }>): Promise<TRemoveSite> {
    if (!this.platform) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'Sign in to remove a site.' };
    try {
      await this.platform.remove(input.id, input.confirm);
      return { ok: true };
    } catch (caught) {
      return problem(Errors.toError(caught));
    }
  }
}

export default defineServerSide({ services: [MyAccountAction, CreateSiteAction, RemoveSiteAction] });
