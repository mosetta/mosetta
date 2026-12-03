// The SPECIMEN's environment (IEditorSide.previewServices): the real panels render against a
// real session — seeded with a small workbench page — instead of forking their markup into mocks
// (code-conventions §7a: a preview is the component, only its WORLD is arranged).
import { DiService } from '@mosetta/di';
import { EDITING_SESSION_TOKEN, EditingSession, IPageDoc } from '@mosetta/content';
import { formatBlueprintRef } from '@mosetta/runtime/naming';

/**
 * The editor's version, as this very module's address names it: a module is served under its full
 * id (`…/@mosetta/editor@0.0.2/treeView/treeView.editor.js`), and every module of the editor
 * shares the editor's version. Read from sources (a test) there is no such address: `0.0.1`.
 */
const EDITOR_VERSION = /\/@mosetta\/editor@([0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?)\//.exec(import.meta.url)?.[1] ?? '0.0.1';

const editorRef = (name: string) => formatBlueprintRef({ pkg: '@mosetta/editor', version: EDITOR_VERSION, tile: name });

// References are the editor's OWN modules: present in every workbench catalog, so a settings
// form's entry lookup resolves. A branch, a named slot and a selection — enough for every panel
// to have something true to say.
const DEMO_PAGE: IPageDoc = {
  id: 'workbench',
  reference: editorRef('page'),
  pattern: '/',
  children: [
    { id: 'pages-1', reference: editorRef('pagesPanel'), children: [] },
    { id: 'canvas-1', reference: editorRef('canvas'), children: [] },
    { id: 'tree-1', reference: editorRef('treeView'), slot: 'side', children: [] },
  ],
};

/**
 * A session already looking at something: the outline has a tree to draw, the settings panel
 * has a selected node — the canvas one, which ships no editor facet, so the panel shows its id,
 * the ssr toggle and the no-form hint. Opened clean (not dirty): the autosave that comes along
 * with any session use never has a reason to write.
 */
export class PreviewEditingSession extends EditingSession {
  constructor() {
    super();
    this.openPage('workbench', 'preview-specimen', DEMO_PAGE);
    this.selectNode('canvas-1');
  }
}

// the decorator applied as a plain call: module sources build without the legacy-decorator
// transform, and a facet must stay buildable by the module pipeline as-is
DiService(EDITING_SESSION_TOKEN)(PreviewEditingSession);
