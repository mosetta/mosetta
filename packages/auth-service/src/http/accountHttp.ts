import { Errors } from '@mosetta/core';
import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { IdentityAccountManager, IdentityAuthorizationService } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE } from '@mosetta/server-action/core';
import { parsePlatformTheme, platformThemeCookie } from '@mosetta/ui/platform-theme';
import { AuthCookies } from '../cookies/cookies';
import { AuthErrorBoundary } from '../errors';
import { IdentityReplies } from '../transport/transport';
import { AccountProgramViews } from './accountProgramViews';
import { AccountRequestParser } from './accountQuery';
import { AccountViews } from './accountViews';
import { identityTheme } from '../ui/identityPage';
import { AuthHttpProtocol } from './httpProtocol';
import type { SqlIdentityAccount } from '@mosetta/tenancy';
import type { IdentitySignIn } from './signIn';

export const IDENTITY_ACCOUNT_PATH = '/account';
const GET_PATHS = new Set(['/account', '/account/program/callback', '/account/program/edit']);
const POST_PATHS = new Set(['/account/revoke', '/account/delete', '/account/clear-ended', '/account/theme', '/account/program/start', '/account/program/edit']);
const SIGN_IN_REDIRECT_PATHS = new Set(['/account', '/account/program/edit']);

interface IAccountPostContext {
  readonly request: Request;
  readonly pathname: string;
  readonly token: string;
  readonly personId: string;
  readonly currentSessionId: string;
}

type TAccountSignIn = Pick<IdentitySignIn, 'access' | 'accountBrowser'> & Partial<Pick<IdentitySignIn, 'revokeAccountSession'>>;

function readFamilyForm(fields: Record<string, string>): { id: string; kind: 'session' | 'program' } {
  if (fields.id === undefined || Object.keys(fields).some((key) => key !== 'id' && key !== 'view')
    || (fields.view !== undefined && fields.view !== 'session')) throw new IdentityError('INVALID_REQUEST');
  return { id: fields.id, kind: fields.view === 'session' ? 'session' : 'program' };
}

function requireEndedKind(fields: Record<string, string>): 'session' | 'program' {
  if (Object.keys(fields).length !== 1 || (fields.kind !== 'session' && fields.kind !== 'program')) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return fields.kind;
}

/** Root-rendered personal account. No palette, project role or JavaScript receives account authority. */
export class IdentityAccountHttp {
  private readonly origin: string;

  private readonly home: string;

  private readonly signIn: TAccountSignIn;

  private readonly account: IdentityAccountManager;

  private readonly authorization?: IdentityAuthorizationService;

  private readonly accounts: Pick<SqlIdentityAccount, 'list'>;

  constructor(
    ...args: [
      origin: string,
      home: string,
      signIn: TAccountSignIn,
      account: IdentityAccountManager,
      accounts: Pick<SqlIdentityAccount, 'list'>,
      authorization?: IdentityAuthorizationService,
    ]
  ) {
    const [origin, home, signIn, account, accounts, authorization] = args;
    if (new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
    this.origin = origin;
    this.home = home;
    this.signIn = signIn;
    this.account = account;
    this.accounts = accounts;
    this.authorization = authorization;
  }

  private static redirect(location: string, clear = false): Response {
    return AuthHttpProtocol.redirect(location, {
      status: 303,
      cookies: clear ? [AuthCookies.header(BROWSER_SESSION_COOKIE, '', { maxAge: 0 })] : [],
    });
  }

  private unauthenticatedResponse(isPost: boolean, url: URL): Response {
    if (!isPost && SIGN_IN_REDIRECT_PATHS.has(url.pathname)) {
      return IdentityAccountHttp.redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + url.pathname + url.search));
    }
    return AccountProgramViews.renderSignInAgainPage();
  }

  private async show(request: Request, token: string, query: URLSearchParams): Promise<Response> {
    const parsed = AccountRequestParser.parseAccountQuery(query);
    const actor = await this.account.actor(token);
    const view = await this.accounts.list(actor.proof, parsed.before, parsed.kind);
    return AccountViews.renderAccountPage({
      kind: parsed.kind,
      theme: identityTheme(request),
      login: actor.person.login,
      home: this.home,
      currentSessionId: actor.proof.sessionId,
      items: view.items,
      projectNames: view.projectNames ?? {},
      before: parsed.before,
      next: view.next,
      preset: parsed.preset,
      project: parsed.project,
      selectedExpiry: parsed.selectedExpiry,
      prefilledLabel: parsed.prefilledLabel,
      updated: parsed.updated,
      canEditProgram: Boolean(this.authorization),
    });
  }

  private async showEdit(token: string, query: URLSearchParams): Promise<Response> {
    if (!this.authorization) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const id = AccountRequestParser.parseEditIdQuery(query);
    const family = await this.account.readProgram(token, id);
    if (!family || AccountViews.isEnded(family)) throw new IdentityError('FORBIDDEN');
    const templates = await this.authorization.templates(token);
    return AccountProgramViews.renderEditPage(family, templates);
  }

  private async saveEdit(token: string, fields: Record<string, string>): Promise<Response> {
    if (!this.authorization) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const id = AccountRequestParser.parseEditFormId(fields);
    const family = await this.account.readProgram(token, id);
    if (!family || AccountViews.isEnded(family)) throw new IdentityError('FORBIDDEN');
    const templates = await this.authorization.templates(token);
    const chosen = AccountRequestParser.resolveEditAllowances(fields, templates);
    if (chosen.length === 0) return AccountProgramViews.renderEditPage(family, templates, true);
    const verified = await this.authorization.verifyCeiling(token, chosen);
    const updated = await this.account.updateProgramCeiling(token, id, verified);
    if (!updated) throw new IdentityError('FORBIDDEN');
    return IdentityAccountHttp.redirect(this.origin + '/account?updated=1');
  }

  private async complete(request: Request, query: URLSearchParams, token: string): Promise<Response> {
    const { state, code } = AccountRequestParser.parseCallbackQuery(query);
    const browser = await this.signIn.accountBrowser(request);
    if (!browser?.completeProgram) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const result = IdentityReplies.value(await browser.completeProgram(state, code, token));
    if (result.denied) return AccountProgramViews.renderCancelledPage();
    return AccountProgramViews.renderProgramKeyPage(result);
  }

  private async startProgram(request: Request, token: string, fields: Record<string, string>): Promise<Response> {
    const parsed = AccountRequestParser.parseProgramStartForm(fields);
    const browser = await this.signIn.accountBrowser(request);
    if (!browser?.prepareProgram) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const nextUrl = new URL(IdentityReplies.value(await browser.prepareProgram(parsed.label, token)).authorizationUrl);
    if (parsed.preset) nextUrl.searchParams.set('preset', parsed.preset.id);
    if (parsed.project) nextUrl.searchParams.set('project', parsed.project);
    if (parsed.expires) nextUrl.searchParams.set('expires', parsed.expires);
    return IdentityAccountHttp.redirect(nextUrl.toString());
  }

  private async handleGet(request: Request, url: URL, token: string): Promise<Response> {
    if (url.pathname === '/account/program/callback') return this.complete(request, url.searchParams, token);
    return this.showEdit(token, url.searchParams);
  }

  private async revokeFamily(context: IAccountPostContext, fields: Record<string, string>): Promise<Response> {
    const { id, kind } = readFamilyForm(fields);
    if (!await this.account.revoke(context.token, id)) throw new IdentityError('FORBIDDEN');
    const isSelf = id === context.currentSessionId;
    if (isSelf) {
      if (this.signIn.revokeAccountSession) {
        await this.signIn.revokeAccountSession(context.request, context.personId);
      } else {
        const browser = await this.signIn.accountBrowser(context.request).catch(() => null);
        await browser?.revoke?.().catch(() => undefined);
      }
    }
    return IdentityAccountHttp.redirect(this.origin + (isSelf ? '/signed-out' : AccountViews.path(kind)), isSelf);
  }

  private async handlePost(context: IAccountPostContext): Promise<Response> {
    const { request, pathname, token } = context;
    const fields = await IdentityBodies.form(request, pathname === '/account/program/edit' ? 16_384 : 4096);
    if (pathname === '/account/theme') {
      const theme = parsePlatformTheme(fields.theme);
      if (!theme || Object.keys(fields).some((key) => key !== 'theme' && key !== 'view')
        || (fields.view !== 'program' && fields.view !== 'session')) throw new IdentityError('INVALID_REQUEST');
      const origin = new URL(this.origin);
      return AuthHttpProtocol.redirect(this.origin + AccountViews.path(fields.view), {
        status: 303,
        cookies: [platformThemeCookie(theme, origin.hostname, origin.protocol === 'https:')],
      });
    }
    if (pathname === '/account/revoke') return this.revokeFamily(context, fields);
    if (pathname === '/account/delete') {
      const { id, kind } = readFamilyForm(fields);
      if (!await this.account.dismiss(token, id)) throw new IdentityError('FORBIDDEN');
      return IdentityAccountHttp.redirect(this.origin + AccountViews.path(kind));
    }
    if (pathname === '/account/clear-ended') {
      const kind = requireEndedKind(fields);
      await this.account.dismissEnded(token, kind);
      return IdentityAccountHttp.redirect(this.origin + AccountViews.path(kind));
    }
    if (pathname === '/account/program/edit') return this.saveEdit(token, fields);
    return this.startProgram(request, token, fields);
  }

  private checkMethod(request: Request, pathname: string): Response | null {
    const allowGet = GET_PATHS.has(pathname);
    const allowPost = POST_PATHS.has(pathname);
    const allowedMethods = [allowGet ? 'GET' : '', allowPost ? 'POST' : ''].filter(Boolean);
    return allowedMethods.includes(request.method) ? null : AuthHttpProtocol.methodNotAllowed(allowedMethods.join(', '));
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!GET_PATHS.has(url.pathname) && !POST_PATHS.has(url.pathname)) return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    const methodError = this.checkMethod(request, url.pathname);
    if (methodError) return methodError;
    const isPost = request.method === 'POST';
    try {
      if (isPost && request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
      const token = await this.signIn.access(request);
      if (!token) return this.unauthenticatedResponse(isPost, url);
      if (!isPost && url.pathname === '/account') return await this.show(request, token, url.searchParams);
      const actor = await this.account.actor(token);
      if (!isPost) return await this.handleGet(request, url, token);
      if (url.search) throw new IdentityError('INVALID_REQUEST');
      return await this.handlePost({
        request,
        pathname: url.pathname,
        token,
        personId: actor.person.id,
        currentSessionId: actor.proof.sessionId,
      });
    } catch (error) {
      const failure = AuthErrorBoundary.toFailure(Errors.toError(error));
      return AccountProgramViews.renderErrorPage(failure.message, failure.status);
    }
  }
}
