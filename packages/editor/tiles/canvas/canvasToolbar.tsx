// Canvas top action bar: preview controls, the viewport switch, provider chrome, tools, version/publish badges, and edit history.
import { ReactElement, useSyncExternalStore } from 'react';
import { useDiOptional } from '@mosetta/react';
import { WORKSPACE_TOKEN } from '../workbench/workspace';
import { chromeFaceOf, PageSettingsIcon } from './providerChrome';
import type { IChromeNode } from './chromeNodes';
import type { INewDraftControl, IPublishControl, IToolFace, IUpdatesControl, TVersionBadge } from './canvasOverlayModel';
import { FullscreenIcon, InspectIcon, RestartIcon, ToolIcon, TreeIcon } from './canvasToolbarIcons';
import { ToolbarEditAndShare, ToolbarStatusAndPublish } from './canvasToolbarSections';
import { ViewportSwitch } from './canvasViewportSwitch';
import type { TViewportPreset } from './canvasViewportPresets';

const noSubscription = (): (() => void) => () => undefined;
const noState = (): null => null;

export interface IActionBarProps {
  readonly inspecting: boolean;
  readonly chromes: readonly IChromeNode[];
  readonly openChrome: string | null;
  readonly onChrome: (id: string) => void;
  readonly tools: readonly IToolFace[];
  readonly openTool: string | null;
  readonly onTool: (id: string) => void;
  readonly pageSettingsOpen: boolean;
  readonly onPageSettings: (() => void) | null;
  readonly version: TVersionBadge | null;
  readonly newDraft: INewDraftControl | null;
  readonly updates: IUpdatesControl | null;
  readonly canCut: boolean;
  readonly canCopy: boolean;
  readonly canPaste: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly previewHref: string;
  readonly onShare: () => void;
  readonly publish: IPublishControl | null;
  readonly onRestart: () => void;
  readonly onFullscreen: () => void;
  readonly viewport: TViewportPreset;
  readonly onViewport: (next: TViewportPreset) => void;
  readonly onInspecting: (on: boolean) => void;
  readonly onCut: () => void;
  readonly onCopy: () => void;
  readonly onPaste: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
}

function ToolbarChromeAndTools({ chromes, openChrome, onChrome, tools, openTool, onTool, pageSettingsOpen, onPageSettings }: {
  readonly chromes: readonly IChromeNode[];
  readonly openChrome: string | null;
  readonly onChrome: (id: string) => void;
  readonly tools: readonly IToolFace[];
  readonly openTool: string | null;
  readonly onTool: (id: string) => void;
  readonly pageSettingsOpen: boolean;
  readonly onPageSettings: (() => void) | null;
}): ReactElement {
  return (
    <>
      {onPageSettings || chromes.length || tools.length ? (
        <span className="canvas-view__divider"
              aria-hidden="true" />
      ) : null}
      {onPageSettings ? (
        <button type="button"
                className={`canvas-view__action${pageSettingsOpen ? ' canvas-view__action--on' : ''}`}
                data-test-id="canvas-page-settings"
                data-action="page-settings"
                data-tooltip={pageSettingsOpen ? 'Close the page’s settings' : 'The page’s own settings: its title, description, cover, server rendering'}
                aria-label="Page settings"
                aria-expanded={pageSettingsOpen}
                onClick={onPageSettings}>
          {PageSettingsIcon}
        </button>
      ) : null}
      {chromes.map((node) => {
        const face = chromeFaceOf(node);
        const open = openChrome === node.id;
        return (
          <button key={node.id}
                  type="button"
                  className={`canvas-view__action${open ? ' canvas-view__action--on' : ''}`}
                  data-test-id="canvas-chrome-toggle"
                  data-action="chrome"
                  data-chrome={node.id}
                  data-tooltip={open ? `Hide: ${face.label.toLowerCase()}` : face.label}
                  aria-label={face.label}
                  aria-expanded={open}
                  onClick={() => onChrome(node.id)}>
            {face.icon}
          </button>
        );
      })}
      {tools.map((tool) => {
        const open = openTool === tool.id;
        return (
          <button key={tool.id}
                  type="button"
                  className={`canvas-view__action${open ? ' canvas-view__action--on' : ''}`}
                  data-test-id="canvas-tool-toggle"
                  data-action="tool"
                  data-tool={tool.id}
                  data-tooltip={open ? `Hide: ${tool.label.toLowerCase()}` : tool.label}
                  aria-label={tool.label}
                  aria-expanded={open}
                  onClick={() => onTool(tool.id)}>
            {tool.iconUrl ? (
              <img className="canvas-view__tool-icon"
                   src={tool.iconUrl}
                   alt="" />
            ) : ToolIcon}
          </button>
        );
      })}
    </>
  );
}

export function ActionBar(props: IActionBarProps): ReactElement {
  const workspace = useDiOptional(WORKSPACE_TOKEN);
  const desk = useSyncExternalStore(workspace?.subscribe ?? noSubscription, workspace?.snapshot ?? noState, noState);
  return (
    <div className="canvas-view__bar">
      {workspace && desk ? (
        <>
          <button type="button"
                  className={`canvas-view__action${desk.treeShown ? ' canvas-view__action--on' : ''}`}
                  data-test-id="canvas-tree-toggle"
                  data-action="tree"
                  data-tooltip={desk.treeShown ? 'Hide the tree' : 'Show the tree — the outline of the page beside the canvas'}
                  aria-label={desk.treeShown ? 'Hide the tree' : 'Show the tree'}
                  aria-pressed={desk.treeShown}
                  onClick={() => workspace.setTreeShown(!desk.treeShown)}>
            {TreeIcon}
          </button>
          <span className="canvas-view__divider"
                aria-hidden="true" />
        </>
      ) : null}
      <button type="button"
              className="canvas-view__action"
              data-test-id="canvas-restart-button"
              data-action="restart"
              data-tooltip="Restart the preview — a fresh page, nothing remembered"
              aria-label="Restart the preview"
              onClick={props.onRestart}>
        {RestartIcon}
      </button>
      <button type="button"
              className="canvas-view__action canvas-view__action--play"
              data-test-id="canvas-fullscreen-button"
              data-action="fullscreen"
              data-tooltip="Full screen — the page over everything else"
              aria-label="Full screen"
              onClick={props.onFullscreen}>
        {FullscreenIcon}
      </button>
      <ViewportSwitch preset={props.viewport}
                      onPreset={props.onViewport} />
      <button type="button"
              className={`canvas-view__action canvas-view__action--picker${props.inspecting ? '' : ' canvas-view__action--off'}`}
              data-test-id="canvas-inspect-toggle"
              data-action="inspect"
              data-inspecting={props.inspecting || undefined}
              data-tooltip={props.inspecting
                ? 'Inspector on — clicks select blocks. Turn it off to use the page itself'
                : 'Inspector off — the page behaves as it will for a visitor'}
              aria-label={props.inspecting ? 'Turn the inspector off' : 'Turn the inspector on'}
              aria-pressed={props.inspecting}
              onClick={() => props.onInspecting(!props.inspecting)}>
        {InspectIcon}
      </button>
      <ToolbarChromeAndTools chromes={props.chromes}
                             openChrome={props.openChrome}
                             onChrome={props.onChrome}
                             tools={props.tools}
                             openTool={props.openTool}
                             onTool={props.onTool}
                             pageSettingsOpen={props.pageSettingsOpen}
                             onPageSettings={props.onPageSettings} />
      <ToolbarStatusAndPublish version={props.version}
                               newDraft={props.newDraft}
                               updates={props.updates}
                               publish={props.publish} />
      <ToolbarEditAndShare canCut={props.canCut}
                           canCopy={props.canCopy}
                           canPaste={props.canPaste}
                           canUndo={props.canUndo}
                           canRedo={props.canRedo}
                           previewHref={props.previewHref}
                           onShare={props.onShare}
                           onCut={props.onCut}
                           onCopy={props.onCopy}
                           onPaste={props.onPaste}
                           onUndo={props.onUndo}
                           onRedo={props.onRedo} />
    </div>
  );
}
