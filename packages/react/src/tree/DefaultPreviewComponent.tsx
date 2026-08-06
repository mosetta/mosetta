import { useComponent } from '../hooks/hooks';
import { ModuleTreeNodeRenderer } from './ModuleTreeNodeRenderer';
import { useModule } from '../hooks/useModule';
import type { IComponentModule } from '../definers';

// The preview a module gets by ASKING for it — `defineEditorModule({ PreviewComponent })`. There
// is no automatic preview: a block rendered on its own, out of any composition, is a guess, and a
// guess shown to a content manager as "this is what you are about to place" is worse than nothing.
// Most blocks do stand on their own, though, so the common answer ships here and costs one line:
//
//   export default defineEditorModule({ Component: …, PreviewComponent: DefaultPreviewComponent });
//
// Whoever needs more — children, a surrounding composition, services of their own — writes their
// own instead, and it is mounted exactly the same way.
//
// WHICH module this previews comes from the component context the host renders it in, so the
// specimen never has to name itself.
export function DefaultPreviewComponent() {
  const { reference } = useComponent();
  const full = `_ns_${reference.namespace}_t_${reference.type}_n_${reference.name}_v_${reference.version}`;
  const module = useModule<IComponentModule<unknown>>(full);
  const settings = module.defaultSettings ? module.defaultSettings() : {};
  return (
    <ModuleTreeNodeRenderer moduleTreeNode={{
      id: '__preview',
      reference: full,
      settings: settings as Record<string, unknown>,
      children: [],
    }} />
  );
}
