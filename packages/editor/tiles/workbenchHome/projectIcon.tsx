// The project's ICON on Home (ADR-0082): its face here, in the sidebar and the cabinet, and the icon
// every page wears in the browser's tab unless a page names its own. An editor uploads a picture or
// removes it — the mosaic and mosetta's own icon stand in again — and has a new one drawn where a
// palette of the site draws icons (the part `icon` it plays: a model draws it from the site's name
// and notes, and sets it). The host keeps the icon where it says; a host that keeps none shows the
// face and offers no change.
import { useState } from 'react';
import { Mosaic } from '@mosetta/ui';
import { MEDIA_UPLOAD_PATH } from '@mosetta/content/media';
import { announceProjectIcon } from '../workbench/projectInfo';
import { drawIconByAction } from '../workbench/paletteRoles';

/** what an icon may be uploaded as — the media store keeps no SVG from a browser */
const ICON_TYPES = 'image/png,image/webp,image/gif,image/jpeg';

type TWork = 'drawing' | 'uploading' | 'removing' | null;

const WORDS: Record<NonNullable<TWork>, string> = { drawing: 'Drawing a new icon…', uploading: 'Uploading…', removing: 'Removing…' };

async function answerOf(res: Response): Promise<{ icon?: string | null; error?: { message?: string } } | null> {
  return (await res.json().catch(() => null)) as { icon?: string | null; error?: { message?: string } } | null;
}

/** a picture put into the project's media — its public address */
async function uploaded(file: File): Promise<string> {
  const signing = await fetch(MEDIA_UPLOAD_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ name: file.name, type: file.type, size: file.size }),
  });
  const signed = (await signing.json().catch(() => null)) as { upload?: { method: string; url: string; headers: Record<string, string> }; url?: string; error?: { message?: string } } | null;
  if (!signing.ok || !signed?.upload || !signed.url) throw new Error(signed?.error?.message ?? `the upload could not start (${signing.status})`);
  const put = await fetch(signed.upload.url, { method: signed.upload.method, headers: signed.upload.headers, body: file });
  if (!put.ok) throw new Error(`the media store refused the picture (${put.status})`);
  return signed.url;
}

/**
 * `path` — where the host keeps the icon, for a person who may change it; null — shown, not changed.
 * `draw` — the action of a palette that draws one (the part `icon` it plays for the site); null —
 * nobody here draws: an icon is uploaded.
 */
export function ProjectIcon({ name, icon, path, draw = null }: { name: string; icon: string | null; path: string | null; draw?: string | null }) {
  const [work, setWork] = useState<TWork>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const run = async (kind: NonNullable<TWork>, step: () => Promise<Response>) => {
    setWork(kind);
    setFailure(null);
    try {
      const res = await step();
      const body = await answerOf(res);
      if (!res.ok) throw new Error(body?.error?.message ?? `the platform answered ${res.status}`);
      announceProjectIcon(body?.icon ?? null);
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setWork(null);
    }
  };
  const upload = (file: File | undefined) => {
    if (!file || !path) return;
    void run('uploading', async () => fetch(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ url: await uploaded(file) }),
    }));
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
      {path ? (
        <span className="workbench__home-icon-actions">
          {work ? <span className="workbench__home-fact-label">{WORDS[work]}</span> : (
            <>
              {draw ? (
                <button type="button"
                        className="workbench__home-notes-edit"
                        data-test-id="workbench-home-icon-draw"
                        data-tooltip="A model draws an icon from the site's name and notes — the tab of every page shows it"
                        onClick={() => void run('drawing', () => drawIconByAction(draw))}>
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
                        onClick={() => void run('removing', () => fetch(path, { method: 'DELETE', headers: { accept: 'application/json' } }))}>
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
