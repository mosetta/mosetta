import { SingleDiToken } from '@mosetta/di';
import type { TRedirectStatus } from '@mosetta/core/internal';
import type { ITilesHolder } from './tokens';

// The head-writing channel — ONE API, two worlds:
// - during a server render the app receives the ssr module's per-request HeadChannel as the
//   `ssrChannel` prop: writes are collected and shipped by HeadTags once the body settles;
// - in the browser there is no channel prop and writes upsert document.head directly (head is
//   NOT part of the hydrated tree — hydrateRoot holds #root only, so no mismatch is possible).

export interface IHeadWriter {
  /** key = tag identity: dedup, last write wins; `html` is RAW inner html — the CALLER escapes */
  addToHead(key: string, tag: string, attributes: Record<string, string>, html?: string): void;
  /** the tag under this key leaves the head — a client-side move sweeps what the next page has no use for */
  removeFromHead?(key: string): void;
  /** every key written so far (a render channel has no use for this; the DOM twin answers) */
  headKeys?(): string[];
}

// what the server threads through the Component prop (the ssr module wraps its per-request
// HeadChannel); the action counter and requestOrigin feed the server-actions slice
export interface ISsrRenderChannel extends IHeadWriter {
  /** The modules linked for this render and its page's version policy. */
  readonly holder?: ITilesHolder;
  beginAction(): void;
  completeAction(): void;
  /**
   * What of a node's settings ships to the browser in the page envelope (useShippedSettings).
   * Keyed by node id, last write wins — a component renders more than once while actions
   * resolve. Optional: an older engine simply ships every node as it is.
   */
  shipSettings?(nodeId: string, settings: Record<string, unknown>): void;
  // origin of the ORIGINAL request (the runner) — server-executed actions target the same
  // HTTP endpoint the browser uses, but the isolate needs it absolute
  readonly requestOrigin?: string;
  /** Redirects the SSR HTTP response immediately and aborts pending renders (first-write-wins). */
  redirect?(location: string, status?: TRedirectStatus): void;
  /** Sets the SSR HTTP status code (e.g. `404`, `403`, `410`). */
  setStatus?(status: number): void;
  /** Canonical origin of the site (from host policy; never spoofable by browser headers). */
  readonly canonicalOrigin?: string | null;
  /** True when the host has Mosetta identity configured for this project. */
  readonly authConfigured?: boolean;
  /** Verified Mosetta caller on `private: true` SSR renders (`null` when anonymous, `undefined` on public renders). */
  readonly caller?: {
    readonly id: string;
    readonly via?: string;
    readonly login?: string;
    readonly may?: readonly unknown[];
  } | null;
}

export const HEAD_WRITER_TOKEN = new SingleDiToken<IHeadWriter>('@mosetta/runtime/head-writer');

// the server HeadTags render stamps the SAME key attribute on its tags, so a client re-write
// REPLACES the server-rendered tag instead of duplicating it
export const HEAD_KEY_ATTRIBUTE = 'data-mosetta-head-key';

// Well-known FRAMEWORK head keys — module writes through useAddToHead are IGNORED (+warn).
// The action cache script is written by the ssr recorder and read by hydration seeding; a
// module upsert under the same key would clobber the shipped cache.
export const ACTION_CACHE_HEAD_KEY = 'mosetta-action-cache';
export const RESERVED_HEAD_KEYS: ReadonlySet<string> = new Set([ACTION_CACHE_HEAD_KEY]);

/**
 * Writes nothing. For a host that renders SOMEONE ELSE'S module inside its own document — the
 * editor previewing a block from the catalog — where a `useAddToHead` in that module would
 * otherwise retitle the host's page or overwrite its meta.
 */
export class NullHeadWriter implements IHeadWriter {
  addToHead(): void {
    // deliberate: the module renders, its head writes are dropped
  }
}

export class DomHeadWriter implements IHeadWriter {
  addToHead(...args: [key: string, tag: string, attributes: Record<string, string>, html?: string]): void {
    const [key, tag, attributes, html] = args;
    if (typeof document === 'undefined') return;
    const next = document.createElement(tag);
    next.setAttribute(HEAD_KEY_ATTRIBUTE, key);
    for (const [name, value] of Object.entries(attributes)) next.setAttribute(name, value);
    if (html !== undefined) next.innerHTML = html;
    const existing = this.find(key);
    if (existing) existing.replaceWith(next);
    else document.head.appendChild(next);
  }

  removeFromHead(key: string): void {
    this.find(key)?.remove();
  }

  headKeys(): string[] {
    if (typeof document === 'undefined') return [];
    return Array.from(document.head.querySelectorAll(`[${HEAD_KEY_ATTRIBUTE}]`))
      .map((el) => el.getAttribute(HEAD_KEY_ATTRIBUTE))
      .filter((key): key is string => key !== null);
  }

  private find(key: string): Element | undefined {
    if (typeof document === 'undefined') return undefined;
    return Array.from(document.head.querySelectorAll(`[${HEAD_KEY_ATTRIBUTE}]`))
      .find((el) => el.getAttribute(HEAD_KEY_ATTRIBUTE) === key);
  }
}
