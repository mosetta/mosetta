// Declarative keyboard shortcuts hook (Escape, Mod+K / Cmd+K / Ctrl+K, etc.) with SSR and input guards.
import { useEffect, useRef } from 'react';

export interface IHotkeyBinding {
  readonly combo: string;
  readonly handler: (event: KeyboardEvent) => void;
  readonly enabled?: boolean;
  readonly allowInInputs?: boolean;
  readonly preventDefault?: boolean;
}

export interface IUseHotkeysOptions {
  readonly target?: EventTarget | null;
  readonly enabled?: boolean;
}

export interface IParsedHotkeyCombo {
  readonly key: string;
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: 'escape',
  return: 'enter',
  space: ' ',
  spacebar: ' ',
};

/** Parses a shortcut string such as `Escape`, `Mod+K`, or `Ctrl+Shift+P` into normalized modifiers and key. */
export function parseHotkeyCombo(combo: string): IParsedHotkeyCombo {
  const parts = combo.split('+').map((part) => part.trim().toLowerCase()).filter(Boolean);
  let mod = false;
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  let key = '';

  for (const part of parts) {
    if (part === 'mod') mod = true;
    else if (part === 'ctrl' || part === 'control') ctrl = true;
    else if (part === 'meta' || part === 'cmd' || part === 'command') meta = true;
    else if (part === 'alt' || part === 'option') alt = true;
    else if (part === 'shift') shift = true;
    else key = KEY_ALIASES[part] ?? part;
  }
  return { key, mod, ctrl, meta, alt, shift };
}

/** Tests whether a KeyboardEvent matches a parsed shortcut combo (`Mod` accepts Meta or Ctrl). */
export function matchesHotkeyCombo(event: KeyboardEvent, parsed: IParsedHotkeyCombo): boolean {
  if (!parsed.key) return false;
  const eventKey = (KEY_ALIASES[event.key.toLowerCase()] ?? event.key.toLowerCase());
  if (eventKey !== parsed.key) return false;
  if (parsed.mod) {
    if (!event.metaKey && !event.ctrlKey) return false;
  } else {
    if (event.ctrlKey !== parsed.ctrl) return false;
    if (event.metaKey !== parsed.meta) return false;
  }
  if (event.altKey !== parsed.alt) return false;
  if (event.shiftKey !== parsed.shift) return false;
  return true;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function canFireInInput(binding: IHotkeyBinding, parsed: IParsedHotkeyCombo): boolean {
  if (binding.allowInInputs !== undefined) return binding.allowInInputs;
  return parsed.key === 'escape' || parsed.mod || parsed.ctrl || parsed.meta;
}

/**
 * Registers keyboard shortcut listeners on `window` (or a custom `target`). Safely no-ops during
 * SSR and ignores bare single-key shortcuts while typing inside form inputs unless `allowInInputs` is set.
 */
export function useHotkeys(
  bindings: readonly IHotkeyBinding[],
  options: IUseHotkeysOptions = {},
): void {
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const enabled = options.enabled !== false;

  useEffect(() => {
    if (!enabled) return;
    const target = options.target !== undefined
      ? options.target
      : (typeof window !== 'undefined' ? window : null);
    if (!target) return;

    function handleKeyDown(rawEvent: Event): void {
      const event = rawEvent as KeyboardEvent;
      const inInput = isEditableTarget(event.target);
      for (const binding of bindingsRef.current) {
        if (binding.enabled === false) continue;
        const parsed = parseHotkeyCombo(binding.combo);
        if (!matchesHotkeyCombo(event, parsed)) continue;
        if (inInput && !canFireInInput(binding, parsed)) continue;
        if (binding.preventDefault !== false) event.preventDefault();
        binding.handler(event);
        return;
      }
    }

    target.addEventListener('keydown', handleKeyDown);
    return () => {
      target.removeEventListener('keydown', handleKeyDown);
    };
  }, [enabled, options.target]);
}
