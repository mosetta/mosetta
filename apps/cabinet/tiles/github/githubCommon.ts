// What the cabinet's pages and its GitHub server module (`github.server.ts`) share: whether the
// platform's GitHub app is there and the person installed it, the repositories it reads for them, and
// the steps of connecting it — each an action of the cabinet's own code.
import { ServerActionToken } from '@mosetta/server-action/core';

import type { IPlatformGithubStatus as IGithubStatus, IPlatformGithubGo as IGithubGo,
  IPlatformGithubDone as IGithubDone, IPlatformRepository as IRepository, TPlatformGithubTo as TGithubTo } from '@mosetta/server-action/server';
export type { IPlatformGithubStatus as IGithubStatus, IPlatformGithubGo as IGithubGo,
  IPlatformGithubDone as IGithubDone, IPlatformRepository as IRepository, TPlatformGithubTo as TGithubTo } from '@mosetta/server-action/server';

const GITHUB = 'github';

export const githubStatusToken = new ServerActionToken<{}, IGithubStatus>({ actionName: 'githubStatus', serverModuleName: GITHUB, tags: ['github'] });
export const githubRepositoriesToken = new ServerActionToken<{}, { repositories: IRepository[] }>({ actionName: 'githubRepositories', serverModuleName: GITHUB, tags: ['github'] });
export const githubGoToken = new ServerActionToken<IGithubGo, TGithubTo>({ actionName: 'githubGo', serverModuleName: GITHUB });
export const githubDoneToken = new ServerActionToken<IGithubDone, TGithubTo>({ actionName: 'githubDone', serverModuleName: GITHUB, invalidates: ['github'] });
