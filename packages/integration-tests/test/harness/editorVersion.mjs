// The editor's version, as its modules' ids spell it: a test that names an editor module follows the
// package — a released editor is a new version, and its ids say so.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(here, '..', '..', '..', 'editor', 'package.json'), 'utf8'));

export const EDITOR_VERSION = version.replace(/[^a-zA-Z0-9]/g, '_');

/** an editor module's full id: `editorId('component', 'page')` */
export const editorId = (type, name) => `_ns_mosetta-editor_t_${type}_n_${name}_v_${EDITOR_VERSION}`;

/** the UI kit's version as people write it (`0.0.2`) — a kit has a version of its own */
export const KIT_VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', '..', '..', 'ui-kit-react', 'package.json'), 'utf8')).version;
