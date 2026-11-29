// WHAT DOES NOT FIT, shown where it is edited. A block that describes its settings (its catalog
// entry's settings schema, ADR-0066) has them checked as they are written: the form's fields that
// hold a value the block does not take wear a red border, and a plaque above the form names every
// issue — a click puts the caret in its field. The draft keeps saving as before (the form writes
// through, nothing is held back); publishing is what refuses settings that do not fit.
import { useEffect } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { INodeSettingsIssue } from '@mosetta/settings/check';

/** the form's field an issue is about: the field named by its path, or by a part of it (`values` for `values.t51`) */
export function fieldOfIssue(path: string, fields: readonly string[]): string | null {
  let best: string | null = null;
  for (const field of fields) {
    if (path !== field && !path.startsWith(`${field}.`)) continue;
    if (!best || field.length > best.length) best = field;
  }
  return best;
}

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The patch that takes the setting at `path` out of `settings` — the top key it lies under, with
 * it gone (a key set to undefined is dropped when the draft is saved)
 */
export function removalPatch(settings: Readonly<Record<string, unknown>>, path: string): Record<string, unknown> {
  const [top, ...rest] = path.split('.');
  const without = (value: unknown, keys: readonly string[]): unknown => {
    if (!keys.length || !isPlain(value)) return undefined;
    const [key, ...deeper] = keys;
    if (!(key in value)) return value;
    const { [key]: inner, ...others } = value;
    if (!deeper.length) return others;
    return { ...others, [key]: without(inner, deeper) };
  };
  return { [top]: rest.length ? without(settings[top], rest) : undefined };
}

const fieldsIn = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('[data-field]')];

const INVALID = 'data-mosetta-invalid';

export function SettingsIssues({ issues, container, onRemove }: {
  issues: readonly INodeSettingsIssue[];
  container: RefObject<HTMLElement | null>;
  /** takes a setting the block does not have out of the node; absent — nothing may be changed */
  onRemove?: (path: string) => void;
}): ReactElement | null {
  // the fields an issue is about wear the mark — kept on them when the form renders anew. After the
  // commit, not in its layout phase: the plaque stands BEFORE the form, and the form's element is
  // not in `container` yet when an earlier sibling's layout effect runs
  const paths = issues.map((issue) => issue.path).join('|');
  useEffect(() => {
    const root = container.current;
    if (!root) return undefined;
    const wrong = paths ? paths.split('|') : [];
    const mark = () => {
      const elements = fieldsIn(root);
      const fields = elements.map((el) => el.getAttribute('data-field') ?? '');
      const invalid = new Set(wrong.map((path) => fieldOfIssue(path, fields)).filter((field): field is string => field !== null));
      for (const el of elements) {
        const on = invalid.has(el.getAttribute('data-field') ?? '');
        if (on !== el.hasAttribute(INVALID)) {
          if (on) el.setAttribute(INVALID, '');
          else el.removeAttribute(INVALID);
        }
      }
    };
    mark();
    const view = root.ownerDocument.defaultView;
    const watch = view?.MutationObserver ? new view.MutationObserver(mark) : null;
    watch?.observe(root, { subtree: true, childList: true });
    return () => {
      watch?.disconnect();
      for (const el of root.querySelectorAll(`[${INVALID}]`)) el.removeAttribute(INVALID);
    };
  }, [container, paths]);

  if (!issues.length) return null;
  const focus = (path: string) => {
    const root = container.current;
    if (!root) return;
    const elements = fieldsIn(root);
    const field = fieldOfIssue(path, elements.map((el) => el.getAttribute('data-field') ?? ''));
    elements.find((el) => el.getAttribute('data-field') === field)?.focus();
  };
  const by = issues.find((issue) => issue.by)?.by;
  return (
    <div className="settings__issues"
         data-test-id="settings-issues"
         role="alert">
      <div className="settings__issues-title">
        {issues.length === 1 ? 'A setting does not fit this block' : `${issues.length} settings do not fit this block`}
        {' '}— the page is not published until it does
      </div>
      <ul className="settings__issues-list">
        {issues.map((issue) => (
          <li key={`${issue.path}:${issue.message}`}
              className="settings__issue-row">
            <button type="button"
                    className="settings__issue"
                    data-test-id="settings-issue"
                    data-issue-path={issue.path}
                    data-issue-kind={issue.kind}
                    onClick={() => focus(issue.path)}>
              {issue.path ? <code>{issue.path}</code> : null}
              {' '}
              {issue.message}
            </button>
            {/* a setting the block does not have has no field to fix it in — it can only go */}
            {issue.kind === 'unknown' && onRemove ? (
              <button type="button"
                      className="settings__issue-remove"
                      data-test-id="settings-issue-remove"
                      data-tooltip="Take this setting out — the block does not have it"
                      onClick={() => onRemove(issue.path)}>Remove</button>
            ) : null}
          </li>
        ))}
      </ul>
      {by ? <div className="settings__issues-note">Checked by the block's version {by}: its own version describes nothing.</div> : null}
    </div>
  );
}
