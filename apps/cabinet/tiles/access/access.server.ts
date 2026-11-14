// A PERSON'S ACCESS FROM PROGRAMS, as the cabinet project's own code (ADR-0087): their tokens —
// what lets the CLI, CI or an assistant act as them — and the CLI's sign-in they approve by a code.
// The registry is this project's database; the words are tenancy's (SqlAccess, issueToken), the
// same the platform's Worker speaks. Each action is the signed-in person's alone: the caller the
// host vouches for names them, and a token is shown in the one answer that makes it.
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ICreateSchema,
  ServerAction,
} from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import type { IDatabase, IServerActionPayload } from '@mosetta/server-action/server';
import { SqlAccess } from '@mosetta/tenancy';
import type { IAccessRegistry, IPerson } from '@mosetta/tenancy';
import { approveSignInToken, createTokenToken, listTokensToken, revokeTokenToken, signInAskedToken } from './accessCommon';
import type { ICreateTokenInput, IMadeToken, ITokens, TApproved, TRevoked, TSignInAsked } from './accessCommon';
import { approveSignIn, makeToken, revokeToken, signInAsked, tokensOf } from './accessLogic';

/** the person the host vouches for — by their id, with how they are shown; null for nobody */
const personOf = (caller: ICaller | null): IPerson | null => (typeof caller?.id === 'string' && caller.id.length > 0 && typeof caller.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0
  ? { id: caller.id, via: caller.via, login: caller.login }
  : null);

/** who asks, for sure — the action was authorized for a person */
const asked = (caller: ICaller | null): IPerson => {
  const person = personOf(caller);
  if (!person) throw new Error('nobody is signed in');
  return person;
};

/** the registry over the project's database */
const accessOf = (db: IDatabase): IAccessRegistry => new SqlAccess(db);

@DiServerAction(listTokensToken, { description: 'The signed-in person\'s access tokens — what they are called, when they end and were last used; never a token itself' })
class ListTokensAction extends ServerAction<{}, ITokens> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize({ caller }: { readonly caller: ICaller | null }) {
    return personOf(caller) !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  action(): Promise<ITokens> {
    return tokensOf(accessOf(this.db), asked(this.caller));
  }
}

@DiServerAction(createTokenToken, { description: 'A new access token of the signed-in person — shown in this answer only' })
class CreateTokenAction extends ServerAction<ICreateTokenInput, IMadeToken> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize({ caller }: { readonly caller: ICaller | null }) {
    return personOf(caller) !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ label: builder.string().max(200), days: builder.number().int().min(1).max(365).optional() });
  }

  action({ input }: IServerActionPayload<ICreateTokenInput>): Promise<IMadeToken> {
    return makeToken(accessOf(this.db), asked(this.caller), input.label, input.days);
  }
}

@DiServerAction(revokeTokenToken, { description: 'Revokes one of the signed-in person\'s tokens' })
class RevokeTokenAction extends ServerAction<{ id: string }, TRevoked> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize({ caller }: { readonly caller: ICaller | null }) {
    return personOf(caller) !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().min(1).max(64) });
  }

  action({ input }: IServerActionPayload<{ id: string }>): Promise<TRevoked> {
    return revokeToken(accessOf(this.db), asked(this.caller), input.id);
  }
}

@DiServerAction(signInAskedToken, { description: 'What a CLI sign-in code asks for — before the person allows it' })
class SignInAskedAction extends ServerAction<{ code: string }, TSignInAsked> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize({ caller }: { readonly caller: ICaller | null }) {
    return personOf(caller) !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ code: builder.string().max(16) });
  }

  action({ input }: IServerActionPayload<{ code: string }>): Promise<TSignInAsked> {
    return signInAsked(accessOf(this.db), input.code.toUpperCase());
  }
}

@DiServerAction(approveSignInToken, { description: 'Allows a CLI sign-in by its code: the CLI then gets a token as the signed-in person' })
class ApproveSignInAction extends ServerAction<{ code: string }, TApproved> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize({ caller }: { readonly caller: ICaller | null }) {
    return personOf(caller) !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ code: builder.string().max(16) });
  }

  action({ input }: IServerActionPayload<{ code: string }>): Promise<TApproved> {
    return approveSignIn(accessOf(this.db), asked(this.caller), input.code.toUpperCase());
  }
}

export default defineServerSide({ services: [ListTokensAction, CreateTokenAction, RevokeTokenAction, SignInAskedAction, ApproveSignInAction] });
