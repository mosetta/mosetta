/**
 * @ui-surface workbench.telemetry-query-bar — Telemetry filter and time-range query bar
 * @ui-case workbench.telemetry-query-bar.query-and-recents — Query bar displays unavailable notice without telemetry capability, validates and submits queries, applies time-range chips, pins period, and manages recents modal
 */
import { defineComponentSide, useDiOptional, useIsPreviewMode, useRoute, useSettings } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { RecentQueriesStore, type IRecentTelemetryQuery } from '../../src/telemetry/telemetryRecents';
import {
  telemetryStateStore,
  type TTelemetrySection,
  useTelemetryLoading,
  useTelemetryQueryState,
} from '../../src/telemetry/telemetryState';
import {
  createQueryBarActions,
  QueryBarController,
  useCopiedFlag,
  useQueryBarSuggestions,
  useTelemetryCatalogSchema,
} from './queryBarController';
import { QueryBarForm } from './queryBarForm';
import { QueryBarHeader } from './queryBarHeader';
import { RecentsModal } from './queryBarRecentsModal';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryQueryBarSettings {
  readonly activeTab?: TTelemetrySection;
  readonly showNav?: boolean;
  readonly placeholder?: string;
}

const DEFAULT_PLACEHOLDER = 'last=1h level=error route=/product/* duration>100ms | count by tile';

function TelemetryUnavailableNotice(): ReactElement {
  return (
    <div className="tel-block tel-block--top"
         data-test-id="telemetry-unavailable">
      <h1 className="tel-title">Telemetry</h1>
      <p className="tel-subtitle">
        Telemetry is not enabled on this host. Configure TELEMETRY_INGEST_URL and TELEMETRY_INGEST_SECRET (or run mosetta dev) to inspect route traces and errors.
      </p>
    </div>
  );
}

function TelemetryQueryBar(): ReactElement {
  const preview = useIsPreviewMode();
  const settings = useSettings<ITelemetryQueryBarSettings>();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN);
  const scopeId = useSelectedScope();
  const { q, executedAtMs } = useTelemetryQueryState();
  const isLoading = useTelemetryLoading();
  const recentsStore = useMemo(() => new RecentQueriesStore(), []);
  const catalog = useTelemetryCatalogSchema(endpoint, preview);
  const { copied, triggerCopy } = useCopiedFlag();

  const [draft, setDraft] = useState(q);
  const [focused, setFocused] = useState(false);
  const [recentsOpen, setRecentsOpen] = useState(false);
  const [recents, setRecents] = useState<IRecentTelemetryQuery[]>(() => (preview ? [] : recentsStore.load()));
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft(q);
  }, [q]);

  const { suggestions, activeIdx, setActiveIdx, listRef } = useQueryBarSuggestions({ draft, focused, catalog });
  const parsedDraft = useMemo(() => QueryBarController.parseDraft(draft), [draft]);
  const period = useMemo(() => QueryBarController.formatPeriod(q, executedAtMs), [q, executedAtMs]);
  const closeRecents = useCallback(() => setRecentsOpen(false), []);

  if (!preview && !endpoint) return <TelemetryUnavailableNotice />;

  const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry');
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);
  const activeTab = QueryBarController.resolveActiveTab(settings.activeTab, pathname);

  const { formActions, applyAndRun } = createQueryBarActions({
    preview, endpoint: endpoint ?? '/__mosetta__/telemetry', activeTab, pathname, base, scopeId, router, draft, q, executedAtMs,
    isParsedOk: parsedDraft.ok, periodInfo: period.info, focused, activeIdx, suggestions,
    recentsStore, inputRef, setDraft, setFocused, setActiveIdx, setRecents, setRecentsOpen, triggerCopy,
  });

  const formState = {
    draft,
    placeholder: settings.placeholder || DEFAULT_PLACEHOLDER,
    periodLabel: period.label,
    isPinned: period.info.isPinned,
    isLoading,
    isParsedOk: parsedDraft.ok,
    parseError: parsedDraft.errorText,
    showSyntaxError: !parsedDraft.ok && (!focused || suggestions.length === 0),
    copied,
    focused,
    activeIdx,
    activeTimeRange: parsedDraft.activeTimeRange,
    recentsCount: recents.length,
    suggestions,
  };

  return (
    <div className="tel-block tel-block--top"
         data-test-id="telemetry-query-bar">
      <QueryBarHeader showNav={settings.showNav !== false}
                      activeTab={activeTab}
                      base={base}
                      query={draft.trim() || q}
                      scopeId={scopeId}
                      onRefresh={() => telemetryStateStore.refresh()} />
      <QueryBarForm state={formState}
                    actions={formActions}
                    inputRef={inputRef}
                    listRef={listRef} />
      <RecentsModal open={recentsOpen}
                    recents={recents}
                    onSelect={(selected) => {
                      setRecentsOpen(false);
                      applyAndRun(selected);
                    }}
                    onRemove={(toRemove) => setRecents(recentsStore.remove(toRemove))}
                    onClearAll={() => setRecents(recentsStore.clear())}
                    onClose={closeRecents} />
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryQueryBarSettings>({
  Component: TelemetryQueryBar,
  defaultSettings() {
    return { showNav: true };
  },
}));
