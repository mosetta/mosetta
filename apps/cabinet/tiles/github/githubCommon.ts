// What the cabinet's pages and its GitHub server module (`github.server.ts`) share: whether the
// platform's GitHub app is there and the person installed it, the repositories it reads for them, and
// the steps of connecting it — each an action of the cabinet's own code.
import { ServerActionToken } from '@mosetta/server-action/core';

export interface IGithubStatus {
  /** the platform has a GitHub app */
  readonly configured: boolean;
  /** how many of its installations the platform knows to be the person's */
  readonly installations: number;
  /** where the app is installed, or the repositories it reads are chosen */
  readonly install: string | null;
}

export interface IRepository {
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
  readonly description: string | null;
}

/** a step that sends the person to GitHub: connect (let the app know them), add (repositories), setup (back from GitHub's own pages) */
export interface IGithubGo {
  readonly step: 'connect' | 'add' | 'setup';
  /** where the person goes back to — a page of the cabinet, or of a project's site */
  readonly back: string | null;
  /** the state GitHub carried back to the setup step */
  readonly state: string | null;
}

/** GitHub's word, back at the callback */
export interface IGithubDone {
  readonly code: string | null;
  readonly state: string | null;
  /** present when GitHub comes back from installing the app */
  readonly setupAction: string | null;
}

/** where the browser goes next — or why not */
export type TGithubTo
  = | { readonly ok: true; readonly to: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

const GITHUB = 'github';

export const githubStatusToken = new ServerActionToken<{}, IGithubStatus>({ actionName: 'githubStatus', serverModuleName: GITHUB, tags: ['github'] });
export const githubRepositoriesToken = new ServerActionToken<{}, { repositories: IRepository[] }>({ actionName: 'githubRepositories', serverModuleName: GITHUB, tags: ['github'] });
export const githubGoToken = new ServerActionToken<IGithubGo, TGithubTo>({ actionName: 'githubGo', serverModuleName: GITHUB });
export const githubDoneToken = new ServerActionToken<IGithubDone, TGithubTo>({ actionName: 'githubDone', serverModuleName: GITHUB, invalidates: ['github'] });
