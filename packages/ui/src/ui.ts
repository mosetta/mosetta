/**
 * @doc Shared UI primitives and scoped CSS
 *
 * Shared headless and styled React UI primitives for Mosetta surfaces and tiles. Styles use
 * granular CSS imports (`@mosetta/ui/base.css` plus per-component slices such as
 * `@mosetta/ui/button.css`) and are never auto-imported from the JS root entrypoint, keeping
 * dependency artifacts CSS-free and sharing component CSS across modules.
 *
 * All generated utility and component classes are scoped under the `.dui-*` prefix (with a
 * `dui-root` container and `dui:` utilities) and integrate directly with host theme CSS variables
 * without leaking global resets into surrounding page markup.
 */
// @mosetta/ui — the shadcn-style base library. Bundled into consumers as a
// dependency artifact; NO css import here (dependency artifacts carry no css) — a consuming
// MODULE imports '@mosetta/ui/base.css' + per-component slices ('@mosetta/ui/button.css', ...)
// — those travel as SHARED dependency-css artifacts, not in the module's scoped css.
// Styling contract: render inside a `dui-root`-classed element (theme vars + scoped preflight
// attach there; the generated utilities are `dui:`-prefixed and var-driven).
export { ClassNames, type TClassValue } from './cn';
export {
  StyleVariants,
  type IVariantsConfig,
  type TVariantAxes,
  type TVariantProps,
} from './variants';
export { UiError, DictationError, type IDictationErrorOptions } from './errors';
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
export {
  InlineMarkup,
  type IWrapSelectionOptions,
  type IWrapSelectionResult,
  type TInlineMarkKind,
  type TInlineNode,
} from './inline';
export { Stack, stackVariants, type IStackProps } from './components/stack';
export { editorForm, FormLabel } from './components/form';
export { Mosaic, MosaicPattern, type IMosaicProps } from './components/mosaic';
export { Composer, COMPOSER_LABELS, type IComposerHandle, type IComposerLabels, type IComposerProps } from './components/composer';
export {
  PlatformTheme,
  usePlatformTheme,
  PLATFORM_THEME_COOKIE,
  PLATFORM_THEME_STORAGE_KEY,
  SITE_THEME_STORAGE_KEY,
  PLATFORM_THEME_DEFAULT,
  type IPlatformThemeOptions,
  type IPlatformThemeState,
  type TPlatformTheme,
  type TPlatformThemeScope,
} from './theme';
export { ThemeToggle, type IThemeToggleProps } from './components/themeToggle';
export { TopProgressBar, type ITopProgressBarProps } from './components/topProgressBar';
export {
  ErrorNotice,
  TraceIdChip,
  extractTraceId,
  type IErrorNoticeProps,
  type ITraceIdChipProps,
} from './components/errorNotice';
export { Select, type IMultiSelectProps, type ISelectBaseProps, type ISelectOption, type ISelectProps, type TSelectProps } from './components/select';
export { Modal, ConfirmDialog, type IModalProps, type IConfirmDialogProps, type TModalSize } from './components/dialog';
export { HelpPopover, type IHelpPopoverProps } from './components/helpPopover';
export {
  HelpPopoverModel,
  type IHelpPopoverPlacement,
  type IHelpPopoverRect,
  type IHelpPopoverSize,
} from './helpPopoverModel';
export {
  SelectModel,
  type ISelectMenuPosition,
  type ISelectRect,
  type ISelectViewport,
} from './selectModel';
export {
  Dictation,
  SpeechDictationController,
  RecordedDictationController,
  useDictation,
  DICTATION_WORDS,
  RECORDING_SECONDS_MAX,
  type IDictation,
  type IDictationController,
  type IDictationOptions,
  type IDictationState,
  type IDictationWords,
  type TTranscribe,
} from './dictation';
export { StylerModel, type IStylerStateOption, type IUpdateDeclarationsOptions } from './stylerModel';
export { StylerForm, type IStylerFormProps, type IStylerPart } from './components/styler';
export {
  DockArrangementCodec,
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
export {
  IconButton,
  type IIconButtonProps,
  type TIconButtonSize,
  type TIconButtonVariant,
} from './components/iconButton';
export {
  SearchInput,
  type ISearchInputProps,
  type TSearchInputSize,
} from './components/searchInput';
export {
  Switch,
  type ISwitchProps,
  type TSwitchSize,
} from './components/switch';
export {
  Checkbox,
  type ICheckboxProps,
} from './components/checkbox';
export {
  FieldRow,
  type IFieldRowProps,
  type TFieldRowLayout,
} from './components/fieldRow';
export {
  PageHeader,
  type IPageHeaderProps,
  type TPageHeaderHeadingLevel,
} from './components/pageHeader';
export {
  SectionCard,
  type ISectionCardProps,
  type TSectionCardElement,
  type TSectionCardPadding,
  type TSectionCardTone,
} from './components/sectionCard';
export {
  EmptyState,
  type IEmptyStateProps,
} from './components/emptyState';
export {
  LoadingSkeleton,
  type ILoadingSkeletonProps,
  type TLoadingSkeletonVariant,
} from './components/loadingSkeleton';
export {
  Badge,
  StatusPill,
  type IBadgeProps,
  type IStatusPillProps,
  type TBadgeSize,
  type TBadgeTone,
} from './components/badge';
export {
  TabsModel,
  type ITabEntry,
} from './tabsModel';
export {
  Tabs,
  TabPanel,
  SegmentedControl,
  type ITabItem,
  type ITabPanelProps,
  type ITabsProps,
  type ISegmentedControlProps,
  type TTabsSize,
} from './components/tabs';
export {
  DataTableModel,
  type IDataTableSort,
  type TDataTableSortDirection,
  type TSortScalar,
} from './dataTableModel';
export {
  DataTable,
  type IDataTableColumn,
  type IDataTableProps,
  type TDataTableAlign,
} from './components/dataTable';
export {
  CopyButton,
  type ICopyButtonProps,
  type TCopyButtonSize,
  type TCopyButtonVariant,
} from './components/copyButton';
