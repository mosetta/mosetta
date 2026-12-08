import { act } from 'react';
import { TestingError } from './errors';

export interface IWaitForOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
}

/** Flushes queued React microtasks inside `act(...)`. */
export async function flushMicrotasks(ticks = 4): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

/** Sets a form control's value via its native prototype setter so React tracks the change. */
export function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(el) as { value?: unknown };
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) descriptor.set.call(el, value);
  else el.value = value;
}

/** Polls an assertion until it stops throwing or the timeout expires. */
export async function waitForAssertion<T>(assertion: () => T, waitOptions: IWaitForOptions = {}): Promise<T> {
  const timeoutMs = waitOptions.timeoutMs ?? 2000;
  const intervalMs = waitOptions.intervalMs ?? 15;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() <= deadline) {
    try {
      return assertion();
    } catch (caught) {
      // fallback: keep polling until the timeout deadline expires
      lastError = caught;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    });
  }
  throw lastError instanceof Error
    ? lastError
    : new TestingError('TESTING_WAIT_TIMEOUT', `Timed out after ${timeoutMs}ms waiting for condition.`);
}

/** Resolves a CSS selector or Element inside a test container, throwing `TestingError` if missing. */
export function resolveDomElement(container: HTMLElement, target: string | Element): Element {
  const el = typeof target === 'string' ? container.querySelector(target) : target;
  if (!el) {
    const label = typeof target === 'string' ? target : '<element>';
    throw new TestingError('TESTING_TARGET_NOT_FOUND', `Element not found for selector "${label}".`);
  }
  return el;
}
