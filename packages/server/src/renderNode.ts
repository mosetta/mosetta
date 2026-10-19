import { ShellRenderer } from './PageRenderer';
import type { IBlueprint, IRenderOptions } from './types';

// Node (build-time SSG) entry: render a single page to its shell HTML directly (no provider/router —
// the caller iterates pages). Reuses the same ShellRenderer the worker uses.
const renderer = new ShellRenderer();

export function renderPage(page: IBlueprint, options: IRenderOptions): string {
  return renderer.render(page, options);
}
