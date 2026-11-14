// The project's ICON on Home (ADR-0082): its face here, in the sidebar and the cabinet, and the icon
// every page wears in the browser's tab unless a page names its own. It is the site's own data: an
// editor uploads a picture or removes it — the mosaic and the host's default stand in again — through
// the editor's own action, and has a new one drawn where a palette of the site draws icons (the part
// `icon` it plays: a model draws it from the site's name and notes, and sets it the same way).
import { useState } from 'react';
import { Mosaic } from '@mosetta/ui';
import { useServerActionCall } from '@mosetta/react/server-action';
import { ICON_BYTES_MAX } from '@mosetta/content/siteIcon';
import { announceProjectIcon } from '../workbench/projectInfo';
import { drawIconByAction } from '../workbench/paletteRoles';
import { setSiteIconToken } from '../content/contentCommon';

/** what an icon may be uploaded as */
const ICON_TYPES = 'image/png,image/webp,image/gif,image/jpeg,image/svg+xml,image/x-icon,.ico';

type TWork = 'drawing' | 'uploading' | 'removing' | null;

const WORDS: Record<NonNullable<TWork>, string> = { drawing: 'Drawing a new icon…', uploading: 'Uploading…', removing: 'Removing…' };

/** a file's bytes, base64 */
async function base64Of(file: File): Promise<string> {
  const view = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(binary);
}

/**
 * `editable` — the person may change the icon (an editor of the site, signed in). `draw` — the
 * action of a palette that draws one (the part `icon` it plays for the site); null — nobody here
 * draws: an icon is uploaded.
 */
export function ProjectIcon({ name, icon, editable, draw = null }: { name: string; icon: string | null; editable: boolean; draw?: string | null }) {
  const [work, setWork] = useState<TWork>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const set = useServerActionCall(setSiteIconToken);
  const run = async (kind: NonNullable<TWork>, step: () => Promise<string | null>) => {
    setWork(kind);
    setFailure(null);
    try {
      announceProjectIcon(await step());
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setWork(null);
    }
  };
  /** the icon as the site's own action leaves it — a refusal thrown in its words */
  const asked = async (ask: Parameters<typeof set>[0]): Promise<string | null> => {
    const answer = await set(ask);
    if (!answer.ok) throw new Error(answer.message);
    return answer.icon;
  };
  const upload = (file: File | undefined) => {
    if (!file) return;
    void run('uploading', async () => {
      if (file.size > ICON_BYTES_MAX) throw new Error(`the picture is larger than ${ICON_BYTES_MAX / 1000} KB`);
      return asked({ picture: { type: file.type || (file.name.toLowerCase().endsWith('.ico') ? 'image/x-icon' : ''), base64: await base64Of(file) } });
    });
  };
  /** a palette draws one and sets it: the address back, or why not */
  const drawn = async (route: string): Promise<string | null> => {
    const res = await drawIconByAction(route);
    const body = (await res.json().catch(() => null)) as { icon?: string | null; error?: { message?: string } } | null;
    if (!res.ok || typeof body?.icon !== 'string') throw new Error(body?.error?.message ?? `the palette answered ${res.status}`);
    return body.icon;
  };
  return (
    <div className={`workbench__home-icon${work ? ' workbench__home-icon--frozen' : ''}`}
         data-test-id="workbench-home-icon"
         data-frozen={work ? true : undefined}
         aria-busy={work ? true : undefined}>
      {icon ? (
        <img className="workbench__home-icon-picture"
             src={icon}
             width={48}
             height={48}
             alt=""
             data-test-id="workbench-home-icon-picture" />
      ) : (
        <Mosaic seed={name}
                size={48}
                className="workbench__home-mosaic" />
      )}
      {editable ? (
        <span className="workbench__home-icon-actions">
          {work ? <span className="workbench__home-fact-label">{WORDS[work]}</span> : (
            <>
              {draw ? (
                <button type="button"
                        className="workbench__home-notes-edit"
                        data-test-id="workbench-home-icon-draw"
                        data-tooltip="A model draws an icon from the site's name and notes — the tab of every page shows it"
                        onClick={() => void run('drawing', () => drawn(draw))}>
                  {icon ? 'Draw a new icon' : 'Draw an icon'}
                </button>
              ) : null}
              <label className="workbench__home-notes-edit workbench__home-icon-upload">
                Upload
                <input type="file"
                       accept={ICON_TYPES}
                       data-test-id="workbench-home-icon-upload"
                       onChange={(e) => {
                         upload(e.target.files?.[0]);
                         e.target.value = '';
                       }} />
              </label>
              {icon ? (
                <button type="button"
                        className="workbench__home-notes-edit"
                        data-test-id="workbench-home-icon-remove"
                        onClick={() => void run('removing', () => asked({ remove: true }))}>
                  Remove
                </button>
              ) : null}
            </>
          )}
        </span>
      ) : null}
      {failure ? <span className="workbench__home-resource-failure">{failure}</span> : null}
    </div>
  );
}
