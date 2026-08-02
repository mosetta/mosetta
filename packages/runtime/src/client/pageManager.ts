import { DiService, SingleDiToken } from '@distrojs/di';
import type { IPage } from '@distrojs/core';

// moved here from the legacy @distrojs/page package (its node-SSR remainder is deleted) —
// the page manager is a client-runtime concern; the react hook (usePage) lives in the binding
// (@distrojs/react), the manager itself is framework-agnostic.
export abstract class PageManager {
  abstract getCurrentPageImpl(): IPage;

  getCurrentPage(): IPage {
    return this.getCurrentPageImpl();
  }
}

export const PAGE_MANAGER_TOKEN = new SingleDiToken<PageManager>('PAGE_MANAGER_TOKEN');

@DiService(PAGE_MANAGER_TOKEN)
export class DefaultPageManager extends PageManager {
  constructor(private readonly page: IPage) {
    super();
  }

  getCurrentPageImpl(): IPage {
    return this.page;
  }
}
