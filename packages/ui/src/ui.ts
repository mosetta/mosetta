// @mosetta/ui — the shadcn-style base library. Bundled into consumers as a
// dependency artifact; NO css import here (dependency artifacts carry no css) — a consuming
// MODULE imports '@mosetta/ui/base.css' + per-component slices ('@mosetta/ui/button.css', ...)
// — those travel as SHARED dependency-css artifacts, not in the module's scoped css.
// Styling contract: render inside a `dui-root`-classed element (theme vars + scoped preflight
// attach there; the generated utilities are `dui:`-prefixed and var-driven).
export { cn, type ClassValue } from './cn';
export { variants, type IVariantsConfig, type VariantProps } from './variants';
export { Button, buttonVariants, type IButtonProps } from './components/button';
export { Input, type IInputProps } from './components/input';
export { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from './components/card';
export {
  Heading,
  Text,
  List,
  ListItem,
  Blockquote,
  type IHeadingProps,
  type ITextProps,
  type IListProps,
  type IBlockquoteProps,
} from './components/typography';
export { Inline } from './components/inline';
export { InlineField, type IInlineFieldProps } from './components/inlineField';
export { parseInline, plainTextOf, isSafeHref, type TInlineNode } from './inline';
export { Stack, stackVariants, type IStackProps } from './components/stack';
export { editorForm, FormLabel } from './components/form';
export { Mosaic, type IMosaicProps } from './components/mosaic';
export { Composer, COMPOSER_LABELS, type IComposerHandle, type IComposerLabels, type IComposerProps } from './components/composer';
export {
  useDictation,
  transcribeAt,
  dictationLanguages,
  withSaid,
  DICTATION_WORDS,
  RECORDING_SECONDS_MAX,
  type IDictation,
  type IDictationWords,
  type TTranscribe,
} from './dictation';
export { StylerForm, type IStylerFormProps, type IStylerPart } from './components/styler';
export {
  serializeArrangement,
  parseArrangement,
  COMPONENT_TAB_PREFIX,
  EMPTY_TAB_PREFIX,
  type IArrangedTab,
  type IArrangedGroup,
  type IArrangedBranch,
  type TArrangedNode,
  type IArrangement,
} from './dockArrangement';
export {
  DockLayout,
  DockTab,
  DockTabRow,
  DOCK_LAYOUT_TOKEN,
  DOCK_TAB_TOKEN,
  DOCK_TAB_ROW_TOKEN,
  type IDockComponent,
  type IDockOpenOptions,
  type IDockOpenable,
  type IDockTabInfo,
  type IDockWant,
  type TDockSide,
} from './dockLayout';
