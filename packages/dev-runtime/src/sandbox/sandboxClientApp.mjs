// Client-side interactive shell for the offline palette sandbox (tile browser, variants, SSR stage, live editor/schema form, SSE reload & error overlay).
import { SANDBOX_CLIENT_LOADER_SCRIPT } from './sandboxClientLoader.mjs';

export function buildSandboxClientScript() {
  return `(function () {
${SANDBOX_CLIENT_LOADER_SCRIPT}

  var THEME_KEY = 'mosetta-sandbox-theme';
  var VIEWPORT_KEY = 'mosetta-sandbox-viewport';

  var els = {
    title: document.getElementById('sbPaletteTitle'),
    version: document.getElementById('sbPaletteVersion'),
    search: document.getElementById('sbSearch'),
    tileList: document.getElementById('sbTileList'),
    stageTitle: document.getElementById('sbStageTitle'),
    stageRef: document.getElementById('sbStageRef'),
    stageSsrBadge: document.getElementById('sbSsrBadge'),
    stageWrap: document.getElementById('sbStageWrap'),
    stageFrame: document.getElementById('sbStageFrame'),
    rerunBtn: document.getElementById('sbRerunSsr'),
    themeLight: document.getElementById('sbThemeLight'),
    themeDark: document.getElementById('sbThemeDark'),
    vpDesktop: document.getElementById('sbVpDesktop'),
    vpMobile: document.getElementById('sbVpMobile'),
    inspectorTitle: document.getElementById('sbInspectorTitle'),
    inspectorMode: document.getElementById('sbInspectorMode'),
    inspectorBody: document.getElementById('sbInspectorBody'),
    resetBtn: document.getElementById('sbResetBtn'),
    tabForm: document.getElementById('sbTabForm'),
    tabJson: document.getElementById('sbTabJson'),
    overlay: document.getElementById('sbOverlay'),
    overlayKind: document.getElementById('sbOverlayKind'),
    overlayText: document.getElementById('sbOverlayText'),
    overlayDismiss: document.getElementById('sbOverlayDismiss'),
    copyLinkBtn: document.getElementById('sbCopyLink'),
  };

  var state = {
    catalog: null,
    loader: null,
    editorMeta: new Map(),
    selectedTileRef: null,
    selectedVariant: '__default__',
    theme: 'light',
    viewport: 'desktop',
    inspectorTab: 'form',
    initialSettings: {},
    currentSettings: {},
    currentChildren: undefined,
    currentStageId: null,
    editorHandle: null,
    draftListeners: new Set(),
    dismissedStamp: '',
    syncTimer: null,
    selectSeq: 0,
  };

  function cloneJson(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (_e) { return {}; }
  }

  function readPref(key, fallback) {
    try { return window.localStorage.getItem(key) || fallback; } catch (_e) { return fallback; }
  }

  function writePref(key, value) {
    try { window.localStorage.setItem(key, value); } catch (_e) { /* ignore storage errors */ }
  }

  function parseHash() {
    var raw = (location.hash || '').replace(/^#/, '');
    var params = new URLSearchParams(raw);
    return {
      tile: params.get('tile') || '',
      variant: params.get('variant') || '__default__',
    };
  }

  function writeHash(tileRef, variant) {
    var params = new URLSearchParams();
    if (tileRef) params.set('tile', tileRef);
    if (variant && variant !== '__default__') params.set('variant', variant);
    var next = '#' + params.toString();
    if (location.hash !== next) history.replaceState(null, '', next);
  }

  function applyTheme(theme) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    els.themeLight.setAttribute('aria-pressed', String(state.theme === 'light'));
    els.themeDark.setAttribute('aria-pressed', String(state.theme === 'dark'));
    writePref(THEME_KEY, state.theme);
    try {
      if (els.stageFrame.contentWindow) {
        els.stageFrame.contentWindow.postMessage({ type: 'sandbox:theme', theme: state.theme }, location.origin);
      }
    } catch (_e) { /* ignore postMessage before load */ }
  }

  function applyViewport(vp) {
    state.viewport = vp === 'mobile' ? 'mobile' : 'desktop';
    els.stageWrap.setAttribute('data-viewport', state.viewport);
    els.vpDesktop.setAttribute('aria-pressed', String(state.viewport === 'desktop'));
    els.vpMobile.setAttribute('aria-pressed', String(state.viewport === 'mobile'));
    writePref(VIEWPORT_KEY, state.viewport);
  }

  function showStatusOverlay(status) {
    if (!status || status.ok !== false) {
      state.dismissedStamp = '';
      els.overlay.setAttribute('data-open', 'false');
      return;
    }
    if (status.stamp && status.stamp === state.dismissedStamp) return;
    var kind = status.build ? 'Build Error' : status.typescript ? 'TypeScript Error' : 'Runtime Error';
    var msg = status.build || status.typescript || status.runtime || 'Unknown error';
    els.overlayKind.textContent = kind;
    els.overlayText.textContent = String(msg);
    els.overlay.setAttribute('data-open', 'true');
    els.overlay.setAttribute('data-stamp', String(status.stamp || ''));
  }

  function connectReloadStream() {
    fetch('/__mosetta_dev__/status.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (s) {
      if (s) showStatusOverlay(s);
    }).catch(function () { /* optional initial status */ });

    var src = new EventSource('/__mosetta__/reload');
    src.onmessage = function (event) {
      if (event.data === 'reload') location.reload();
    };
    src.addEventListener('status', function (event) {
      try {
        showStatusOverlay(JSON.parse(event.data));
      } catch (_e) { /* ignore malformed status */ }
    });
  }

  function unwrapSchema(prop) {
    if (!prop || typeof prop !== 'object') return {};
    if (Array.isArray(prop.anyOf)) {
      var nn = prop.anyOf.find(function (s) { return s && s.type !== 'null'; });
      if (nn) return Object.assign({}, prop, nn);
    }
    if (Array.isArray(prop.oneOf)) {
      var nn2 = prop.oneOf.find(function (s) { return s && s.type !== 'null'; });
      if (nn2) return Object.assign({}, prop, nn2);
    }
    if (Array.isArray(prop.type)) {
      var primary = prop.type.find(function (t) { return t !== 'null'; }) || prop.type[0];
      return Object.assign({}, prop, { type: primary });
    }
    return prop;
  }

  function schemaDefaults(schema) {
    var result = {};
    if (!schema || typeof schema !== 'object' || !schema.properties) return result;
    Object.keys(schema.properties).forEach(function (key) {
      var prop = unwrapSchema(schema.properties[key]);
      if (Object.prototype.hasOwnProperty.call(prop, 'default')) result[key] = cloneJson(prop.default);
      else if (Array.isArray(prop.enum) && prop.enum.length > 0) result[key] = prop.enum[0];
      else if (prop.type === 'boolean') result[key] = false;
      else if (prop.type === 'number' || prop.type === 'integer') result[key] = 0;
      else if (prop.type === 'string') result[key] = '';
      else if (prop.type === 'array') result[key] = [];
      else if (prop.type === 'object') result[key] = prop.properties ? schemaDefaults(prop) : {};
    });
    return result;
  }

  function notifyDraftChange() {
    state.draftListeners.forEach(function (fn) {
      try { fn(); } catch (_e) { /* ignore listener error */ }
    });
    try {
      if (els.stageFrame.contentWindow) {
        els.stageFrame.contentWindow.postMessage({
          type: 'sandbox:patch-settings',
          nodeId: 'sandbox-tile',
          settings: cloneJson(state.currentSettings),
          children: state.currentChildren,
        }, location.origin);
      }
    } catch (_e) { /* ignore before frame loads */ }
    scheduleStageSync();
  }

  function scheduleStageSync() {
    if (!state.currentStageId || !state.selectedTileRef) return;
    if (state.syncTimer) clearTimeout(state.syncTimer);
    var tile = findTile(state.selectedTileRef);
    if (!tile) return;
    var stageId = state.currentStageId;
    var payload = {
      tileRef: tile.ref,
      settings: cloneJson(state.currentSettings),
      children: state.currentChildren ? cloneJson(state.currentChildren) : undefined,
      theme: state.theme,
    };
    state.syncTimer = setTimeout(function () {
      state.syncTimer = null;
      if (state.currentStageId !== stageId) return;
      fetch('/__mosetta_sandbox__/stage/' + encodeURIComponent(stageId), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(function () { /* best-effort stage sync */ });
    }, 140);
  }

  function findTile(ref) {
    if (!state.catalog) return null;
    return state.catalog.tiles.find(function (t) { return t.ref === ref || t.name === ref; }) || null;
  }

  function unmountEditor() {
    if (state.editorHandle && typeof state.editorHandle.unmount === 'function') {
      try { state.editorHandle.unmount(); } catch (_e) { /* ignore */ }
    }
    state.editorHandle = null;
    state.draftListeners.clear();
    els.inspectorBody.innerHTML = '';
  }

  function renderSidebar() {
    var query = (els.search.value || '').trim().toLowerCase();
    els.tileList.innerHTML = '';
    var tiles = (state.catalog && state.catalog.tiles) || [];
    var filtered = tiles.filter(function (tile) {
      return !query || tile.name.toLowerCase().indexOf(query) >= 0 || tile.pkg.toLowerCase().indexOf(query) >= 0;
    });
    if (filtered.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'sb-empty';
      empty.textContent = tiles.length === 0 ? 'No tiles found in tiles/.' : 'No matching tiles.';
      els.tileList.appendChild(empty);
      return;
    }

    filtered.forEach(function (tile) {
      var group = document.createElement('div');
      group.className = 'sb-tile-group';

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sb-tile-btn';
      btn.setAttribute('data-test-id', 'sandbox-tile-item');
      btn.setAttribute('data-tile-name', tile.name);
      btn.setAttribute('aria-current', String(state.selectedTileRef === tile.ref && state.selectedVariant === '__default__'));

      var top = document.createElement('div');
      top.className = 'sb-tile-row';
      var nameSpan = document.createElement('span');
      nameSpan.className = 'sb-tile-name';
      nameSpan.textContent = tile.name;
      top.appendChild(nameSpan);
      btn.appendChild(top);

      var facets = document.createElement('div');
      facets.className = 'sb-facets';
      var meta = state.editorMeta.get(tile.ref);
      if (tile.hasEditor) addChip(facets, 'editor');
      if (tile.hasServer) addChip(facets, 'server');
      if (meta && meta.preview) addChip(facets, meta.preview === 'self' ? 'preview:self' : 'preview:tree');
      if (meta && meta.variants.length > 0) addChip(facets, meta.variants.length + ' variants');
      btn.appendChild(facets);

      btn.addEventListener('click', function () {
        selectTileVariant(tile.ref, '__default__');
      });
      group.appendChild(btn);

      if (meta && (meta.variants.length > 0 || meta.preview)) {
        var vList = document.createElement('div');
        vList.className = 'sb-variant-list';

        var defBtn = makeVariantButton(tile.ref, '__default__', 'Default', meta.preview ? 'preview' : '');
        vList.appendChild(defBtn);
        meta.variants.forEach(function (v) {
          vList.appendChild(makeVariantButton(tile.ref, v.name, v.name, ''));
        });
        group.appendChild(vList);
      }

      els.tileList.appendChild(group);
    });
  }

  function addChip(parent, text) {
    var span = document.createElement('span');
    span.className = 'sb-facet-chip';
    span.textContent = text;
    parent.appendChild(span);
  }

  function makeVariantButton(tileRef, variantKey, label, badge) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sb-variant-btn';
    btn.setAttribute('data-test-id', 'sandbox-variant-item');
    btn.setAttribute('data-variant-name', variantKey);
    btn.setAttribute('aria-current', String(state.selectedTileRef === tileRef && state.selectedVariant === variantKey));
    var lbl = document.createElement('span');
    lbl.textContent = label;
    btn.appendChild(lbl);
    if (badge) addChip(btn, badge);
    btn.addEventListener('click', function () {
      selectTileVariant(tileRef, variantKey);
    });
    return btn;
  }

  async function loadEditorSide(tile) {
    if (!tile.hasEditor || !tile.editorId) return null;
    if (state.editorMeta.has(tile.ref)) return state.editorMeta.get(tile.ref);
    try {
      await state.loader.ensureCss(tile.editorId);
      var ns = await state.loader.importModule(tile.editorId);
      var side = ns && ns.default ? ns.default : ns;
      var meta = {
        side: side,
        hasForm: Boolean(side && typeof side.Component === 'function'),
        preview: side && side.preview ? side.preview : null,
        variants: Array.isArray(side && side.variants) ? side.variants : [],
      };
      state.editorMeta.set(tile.ref, meta);
      return meta;
    } catch (_e) {
      return null;
    }
  }

  async function loadDefaultSettings(tile) {
    var fromSchema = schemaDefaults(tile.settingsSchema);
    try {
      var ns = await state.loader.importModule(tile.id);
      var side = ns && ns.default ? ns.default : ns;
      if (side && typeof side.defaultSettings === 'function') {
        var defaults = side.defaultSettings();
        if (defaults && typeof defaults === 'object') {
          return Object.assign({}, fromSchema, cloneJson(defaults));
        }
      }
    } catch (_e) { /* fall back to schema defaults */ }
    return fromSchema;
  }

  async function mountCustomEditorForm(tile, meta) {
    var rootRef = state.catalog.rootRef;
    if (!rootRef || !tile.editorId) return false;
    var diMod = await state.loader.resolvePkg('@mosetta/di');
    if (!diMod || !diMod.DiContainer || !diMod.SingleDiToken) return false;
    await state.loader.ensureCss(tile.editorId);
    await state.loader.preloadModule(rootRef);
    await state.loader.preloadModule(tile.editorId);
    var rootEntry = globalThis.__mosettaModules__.getModule(rootRef);
    var rootMod = rootEntry && rootEntry.module;
    if (!rootMod || typeof rootMod.mount !== 'function') return false;

    var parentDi = new diMod.DiContainer();
    var token = new diMod.SingleDiToken('@mosetta/react/settings-draft');
    parentDi.registerValueOfToken(token, {
      snapshot: function () { return state.currentSettings; },
      subscribe: function (listener) {
        state.draftListeners.add(listener);
        return function () { state.draftListeners.delete(listener); };
      },
      update: function (patch) {
        if (!patch || typeof patch !== 'object') return;
        state.currentSettings = Object.assign({}, state.currentSettings, patch);
        notifyDraftChange();
      },
    });

    var host = document.createElement('div');
    host.setAttribute('data-test-id', 'sandbox-custom-editor');
    els.inspectorBody.appendChild(host);
    state.editorHandle = rootMod.mount(host, {
      tree: {
        id: 'sandbox-editor-root',
        reference: rootRef,
        children: [{
          id: 'sandbox-editor-form',
          reference: tile.editorId,
          settings: {},
          children: [],
        }],
      },
      parentDi: parentDi,
    });
    return true;
  }

  function renderJsonInspector() {
    var wrap = document.createElement('div');
    wrap.className = 'sb-field';
    var lbl = document.createElement('div');
    lbl.className = 'sb-field-label';
    lbl.textContent = 'Settings JSON';
    wrap.appendChild(lbl);
    var ta = document.createElement('textarea');
    ta.setAttribute('data-test-id', 'sandbox-json-input');
    ta.rows = 12;
    ta.value = JSON.stringify(state.currentSettings, null, 2);
    var errEl = document.createElement('div');
    errEl.className = 'sb-field-error';
    ta.addEventListener('input', function () {
      try {
        var parsed = JSON.parse(ta.value);
        errEl.textContent = '';
        state.currentSettings = parsed && typeof parsed === 'object' ? parsed : {};
        notifyDraftChange();
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
    wrap.appendChild(ta);
    wrap.appendChild(errEl);
    els.inspectorBody.appendChild(wrap);
  }

  function renderSchemaInspector(tile) {
    var schema = tile.settingsSchema;
    var props = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    var keys = props ? Object.keys(props) : [];
    if (keys.length === 0) {
      renderJsonInspector();
      return;
    }
    var formWrap = document.createElement('div');
    formWrap.setAttribute('data-test-id', 'sandbox-schema-form');
    formWrap.style.display = 'flex';
    formWrap.style.flexDirection = 'column';
    formWrap.style.gap = '12px';

    keys.forEach(function (key) {
      var prop = unwrapSchema(props[key]);
      var field = document.createElement('div');
      field.className = 'sb-field';
      var lbl = document.createElement('div');
      lbl.className = 'sb-field-label';
      var nameSpan = document.createElement('span');
      nameSpan.textContent = key;
      var typeSpan = document.createElement('span');
      typeSpan.className = 'sb-field-type';
      typeSpan.textContent = Array.isArray(prop.enum) ? 'enum' : (prop.type || 'any');
      lbl.appendChild(nameSpan);
      lbl.appendChild(typeSpan);
      field.appendChild(lbl);
      if (prop.description) {
        var desc = document.createElement('div');
        desc.className = 'sb-field-desc';
        desc.textContent = prop.description;
        field.appendChild(desc);
      }
      var val = state.currentSettings[key];

      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        var grp = document.createElement('div');
        grp.className = 'sb-enum-group';
        prop.enum.forEach(function (opt) {
          var optBtn = document.createElement('button');
          optBtn.type = 'button';
          optBtn.className = 'sb-enum-btn';
          optBtn.textContent = String(opt);
          optBtn.setAttribute('aria-pressed', String(val === opt));
          optBtn.addEventListener('click', function () {
            var next = Object.assign({}, state.currentSettings);
            next[key] = opt;
            state.currentSettings = next;
            Array.prototype.forEach.call(grp.children, function (c) {
              c.setAttribute('aria-pressed', String(c === optBtn));
            });
            notifyDraftChange();
          });
          grp.appendChild(optBtn);
        });
        field.appendChild(grp);
      } else if (prop.type === 'boolean') {
        var chkLabel = document.createElement('label');
        chkLabel.className = 'sb-check';
        var chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.name = key;
        chk.checked = Boolean(val);
        var txt = document.createElement('span');
        txt.textContent = chk.checked ? 'true' : 'false';
        chk.addEventListener('change', function () {
          var next = Object.assign({}, state.currentSettings);
          next[key] = chk.checked;
          state.currentSettings = next;
          txt.textContent = chk.checked ? 'true' : 'false';
          notifyDraftChange();
        });
        chkLabel.appendChild(chk);
        chkLabel.appendChild(txt);
        field.appendChild(chkLabel);
      } else if (prop.type === 'number' || prop.type === 'integer') {
        var num = document.createElement('input');
        num.type = 'number';
        num.name = key;
        if (prop.type === 'integer') num.step = '1';
        if (typeof val === 'number') num.value = String(val);
        num.addEventListener('input', function () {
          var parsed = num.value === '' ? 0 : Number(num.value);
          var next = Object.assign({}, state.currentSettings);
          next[key] = Number.isNaN(parsed) ? 0 : parsed;
          state.currentSettings = next;
          notifyDraftChange();
        });
        field.appendChild(num);
      } else if (prop.type === 'array' || prop.type === 'object') {
        var ta = document.createElement('textarea');
        ta.name = key;
        ta.value = JSON.stringify(val !== undefined ? val : (prop.type === 'array' ? [] : {}), null, 2);
        var errEl = document.createElement('div');
        errEl.className = 'sb-field-error';
        ta.addEventListener('input', function () {
          try {
            var parsed = JSON.parse(ta.value);
            errEl.textContent = '';
            var next = Object.assign({}, state.currentSettings);
            next[key] = parsed;
            state.currentSettings = next;
            notifyDraftChange();
          } catch (err) {
            errEl.textContent = err.message;
          }
        });
        field.appendChild(ta);
        field.appendChild(errEl);
      } else {
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.name = key;
        inp.value = val !== undefined && val !== null ? String(val) : '';
        inp.addEventListener('input', function () {
          var next = Object.assign({}, state.currentSettings);
          next[key] = inp.value;
          state.currentSettings = next;
          notifyDraftChange();
        });
        field.appendChild(inp);
      }
      formWrap.appendChild(field);
    });
    els.inspectorBody.appendChild(formWrap);
  }

  async function renderInspector(tile, meta) {
    unmountEditor();
    els.tabForm.setAttribute('aria-pressed', String(state.inspectorTab === 'form'));
    els.tabJson.setAttribute('aria-pressed', String(state.inspectorTab === 'json'));
    if (state.inspectorTab === 'json') {
      els.inspectorMode.textContent = 'JSON';
      renderJsonInspector();
      return;
    }
    if (meta && meta.hasForm) {
      els.inspectorMode.textContent = '.editor.tsx';
      var mounted = await mountCustomEditorForm(tile, meta).catch(function () { return false; });
      if (mounted) return;
    }
    els.inspectorMode.textContent = tile.settingsSchema ? 'Zod Schema' : 'JSON';
    renderSchemaInspector(tile);
  }

  async function loadSsrStage(tile, previewTree) {
    els.stageSsrBadge.textContent = 'SSR...';
    var res = await fetch('/__mosetta_sandbox__/stage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tileRef: tile.ref,
        settings: state.currentSettings,
        children: state.currentChildren,
        previewTree: previewTree,
        theme: state.theme,
      }),
    });
    if (!res.ok) {
      els.stageSsrBadge.textContent = 'Stage Error';
      return;
    }
    var data = await res.json();
    state.currentStageId = data.stageId;
    els.stageFrame.src = data.stageUrl;
  }

  async function selectTileVariant(tileRef, variantKey) {
    var tile = findTile(tileRef);
    if (!tile) return;
    if (state.syncTimer) {
      clearTimeout(state.syncTimer);
      state.syncTimer = null;
    }
    state.currentStageId = null;
    var seq = ++state.selectSeq;
    state.selectedTileRef = tile.ref;
    state.selectedVariant = variantKey || '__default__';
    writeHash(tile.ref, state.selectedVariant);

    var meta = await loadEditorSide(tile);
    var baseSettings = await loadDefaultSettings(tile);
    if (seq !== state.selectSeq) return;

    var chosenVariant = state.selectedVariant !== '__default__' && meta
      ? meta.variants.find(function (v) { return v.name === state.selectedVariant; }) || null
      : null;

    var mergedSettings = chosenVariant && chosenVariant.settings
      ? Object.assign({}, baseSettings, cloneJson(chosenVariant.settings))
      : baseSettings;
    var previewTree = !chosenVariant && meta && meta.preview && typeof meta.preview === 'object'
      ? meta.preview
      : null;

    state.initialSettings = cloneJson(mergedSettings);
    state.currentSettings = cloneJson(mergedSettings);
    state.currentChildren = chosenVariant && Array.isArray(chosenVariant.children)
      ? cloneJson(chosenVariant.children)
      : undefined;

    els.stageTitle.textContent = tile.name + (chosenVariant ? ' / ' + chosenVariant.name : '');
    els.stageRef.textContent = tile.ref;
    els.inspectorTitle.textContent = 'Settings';

    renderSidebar();
    await renderInspector(tile, meta);
    await loadSsrStage(tile, previewTree);
  }

  async function bootstrap() {
    applyTheme(readPref(THEME_KEY, 'light'));
    applyViewport(readPref(VIEWPORT_KEY, 'desktop'));
    connectReloadStream();

    var res = await fetch('/__mosetta_sandbox__/catalog.json');
    if (!res.ok) return;
    state.catalog = await res.json();
    state.loader = createSandboxLoader(state.catalog);

    els.title.textContent = state.catalog.paletteTitle || state.catalog.paletteName;
    els.version.textContent = 'v' + state.catalog.paletteVersion;

    await Promise.all((state.catalog.tiles || []).map(function (tile) {
      return tile.hasEditor ? loadEditorSide(tile) : Promise.resolve(null);
    }));
    renderSidebar();

    var fromHash = parseHash();
    var initialTile = (fromHash.tile && findTile(fromHash.tile)) || (state.catalog.tiles && state.catalog.tiles[0]);
    if (initialTile) {
      await selectTileVariant(initialTile.ref, fromHash.variant);
    }
  }

  els.themeLight.addEventListener('click', function () { applyTheme('light'); });
  els.themeDark.addEventListener('click', function () { applyTheme('dark'); });
  els.vpDesktop.addEventListener('click', function () { applyViewport('desktop'); });
  els.vpMobile.addEventListener('click', function () { applyViewport('mobile'); });
  els.search.addEventListener('input', renderSidebar);
  els.rerunBtn.addEventListener('click', function () {
    var tile = findTile(state.selectedTileRef);
    if (tile) loadSsrStage(tile, null);
  });
  els.resetBtn.addEventListener('click', function () {
    state.currentSettings = cloneJson(state.initialSettings);
    var tile = findTile(state.selectedTileRef);
    if (tile) {
      renderInspector(tile, state.editorMeta.get(tile.ref) || null);
      notifyDraftChange();
    }
  });
  els.tabForm.addEventListener('click', function () {
    state.inspectorTab = 'form';
    var tile = findTile(state.selectedTileRef);
    if (tile) renderInspector(tile, state.editorMeta.get(tile.ref) || null);
  });
  els.tabJson.addEventListener('click', function () {
    state.inspectorTab = 'json';
    var tile = findTile(state.selectedTileRef);
    if (tile) renderInspector(tile, state.editorMeta.get(tile.ref) || null);
  });
  els.overlayDismiss.addEventListener('click', function () {
    state.dismissedStamp = els.overlay.getAttribute('data-stamp') || 'dismissed';
    els.overlay.setAttribute('data-open', 'false');
  });
  if (els.copyLinkBtn) {
    els.copyLinkBtn.addEventListener('click', function () {
      var cmd = 'mosetta link https://';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(cmd).then(function () {
          els.copyLinkBtn.textContent = 'Copied';
          setTimeout(function () { els.copyLinkBtn.textContent = 'Copy'; }, 1400);
        }).catch(function () { /* ignore clipboard errors */ });
      }
    });
  }
  window.addEventListener('message', function (event) {
    if (event.origin !== location.origin) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'sandbox:stage-ready') {
      els.stageSsrBadge.textContent = msg.ssrRendered ? 'SSR + Hydrated' : 'Client Mounted';
    }
  });

  bootstrap();
})();`;
}
