// The cabinet's server module. It holds NO privilege: the projects it shows are named in its own
// runtime config, each one is asked through the same public description endpoint any client of
// the platform may call, and the person's session — handed in by the trust boundary — is what
// the projects answer "editor" to. The platform is its own tenant, not its own supervisor.
import { CALLER_TOKEN, DiInject, DiServerAction, defineServerActionsModule, ServerAction } from '@distrojs/server-action/server';
import type { ICaller, ICreateSchema, IServerActionPayload } from '@distrojs/server-action/server';
import { CONTENT_TRANSPORT_TOKEN, DevContentTransport } from '@distrojs/content';
import type { IContentTransport } from '@distrojs/content';
import { projectsToken } from './cabinetCommon';
import type { IProjectCard, TProjectsResult } from './cabinetCommon';

const PROJECT_PATH = '/__distrojs__/project';

@DiServerAction(projectsToken)
class ProjectsAction extends ServerAction<{}, TProjectsResult> {
  constructor(
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly content: IContentTransport,
  ) {
    super();
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(_: IServerActionPayload<{}>): Promise<TProjectsResult> {
    if (!this.caller) return { ok: false, code: 'SIGN_IN_REQUIRED' };
    const config = ((await this.content.read('config.json')) ?? {}) as { projects?: unknown };
    const hosts = Array.isArray(config.projects) ? config.projects.filter((h): h is string => typeof h === 'string' && /^[a-z0-9.-]+$/i.test(h)) : [];
    const projects = await Promise.all(hosts.map((host) => this.describe(host)));
    return { ok: true, login: this.caller.login, projects };
  }

  /** the project speaks for itself; the person's session goes along so it may say "editor" */
  private async describe(host: string): Promise<IProjectCard> {
    const empty: IProjectCard = { host, publicOrigin: '', workbench: '/workbench', pages: [], editor: false };
    try {
      const res = await fetch(`https://${host}${PROJECT_PATH}`, {
        headers: this.caller?.token ? { cookie: `distrojs-session=${encodeURIComponent(this.caller.token)}` } : {},
      });
      if (!res.ok) return { ...empty, error: `${res.status}` };
      const body = (await res.json()) as Partial<IProjectCard>;
      return {
        host,
        publicOrigin: typeof body.publicOrigin === 'string' ? body.publicOrigin : '',
        workbench: typeof body.workbench === 'string' ? body.workbench : '/workbench',
        pages: Array.isArray(body.pages) ? body.pages : [],
        editor: body.editor === true,
      };
    } catch (e) {
      return { ...empty, error: String((e as Error).message ?? e) };
    }
  }
}

export default defineServerActionsModule({
  services: [DevContentTransport, ProjectsAction],
});
