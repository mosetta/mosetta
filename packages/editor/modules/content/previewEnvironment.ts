// The SPECIMEN's environment (IEditorModule.previewServices): the real panels render against a
// real session — seeded with a small workbench page — instead of forking their markup into mocks
// (code-conventions §7a: a preview is the component, only its WORLD is arranged).
import { DiService } from '@distrojs/di';
import { EDITING_SESSION_TOKEN, EditingSession, IPageDoc } from '@distrojs/content';

const editorRef = (name: string) => `_ns_distrojs-editor_t_component_n_${name}_v_0_0_1`;

// References are the editor's OWN modules: present in every workbench catalog, so the settings
// panel's entry lookup resolves. A branch, a named slot and a selection — enough for every panel to have
// something true to say.
const DEMO_PAGE: IPageDoc = {
  id: 'workbench',
  reference: editorRef('page'),
  pattern: '/',
  children: [
    { id: 'palette-1', reference: editorRef('palette'), children: [] },
    { id: 'canvas-1', reference: editorRef('canvas'), children: [] },
    { id: 'settings-1', reference: editorRef('settings'), slot: 'side', children: [] },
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
