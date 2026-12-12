// The identity pages share the cabinet palette and need no network requests to render.
export const identityStyles = `
  :root {
    --canvas: var(--nc-bg);
    --surface: var(--nc-surface);
    --ink: var(--nc-ink);
    --muted: var(--nc-muted);
    --line: var(--nc-border);
    --soft: var(--nc-surface-2);
    --accent: var(--nc-accent);
    --accent-hover: var(--nc-accent-hover);
    --accent-soft: var(--nc-accent-soft);
    --danger: var(--nc-danger);
    --danger-soft: var(--nc-danger-soft);
    --radius: 14px;
    --sans: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
    --display: 'Bricolage Grotesque', var(--sans);
    --mono: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: var(--canvas); color: var(--ink); font: 15px/1.55 var(--sans); }
  :focus-visible { outline: none; box-shadow: var(--nc-focus-shadow); }
  .field :is(input, select):focus, .key-input:focus { border-color: var(--accent); background: var(--soft); box-shadow: none; }
  .shell { width: min(100%, 36rem); margin: 0 auto; padding: clamp(1.25rem, 6vw, 4rem) clamp(1rem, 4vw, 2rem) 3rem; }
  .shell--consent { width: min(100%, 48rem); }
  .shell--account { width: min(100%, 62rem); }
  .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem 1.5rem; margin-bottom: 1.25rem; }
  .brand { display: inline-flex; align-items: center; gap: .6rem; font: 700 21px/1 var(--display); letter-spacing: -.02em; }
  .mosaic { display: grid; grid: repeat(4, 1fr) / repeat(4, 1fr); gap: 1px; width: 24px; height: 24px; }
  .mosaic i { border-radius: 1px; background: var(--nc-surface-strong); }
  .mosaic .blue { background: var(--nc-info); }
  .mosaic .teal { background: var(--nc-success); }
  .mosaic .yellow { background: var(--nc-warning); }
  .mosaic .coral { background: var(--nc-danger); }
  .mosaic .purple { background: var(--nc-purple); }
  .main, .panel { border: 1px solid var(--line); border-radius: var(--radius); }
  .main { background: var(--surface); padding: clamp(1.25rem, 4vw, 2.5rem); box-shadow: var(--nc-shadow-sm); }
  .shell--account .main { background: transparent; border: 0; box-shadow: none; padding: .75rem 0 0; }
  h1, h2, h3 { margin: 0; font-family: var(--display); line-height: 1.15; overflow-wrap: anywhere; }
  h1 { font-size: clamp(1.9rem, 5vw, 2.5rem); letter-spacing: -.04em; }
  h2 { font-size: 1.375rem; letter-spacing: -.02em; }
  h3 { font-size: 1.125rem; letter-spacing: -.015em; }
  p { margin: .75rem 0 0; color: var(--muted); overflow-wrap: anywhere; }
  .lead { margin-top: .75rem; font-size: 1rem; }
  .hint { font-size: .875rem; }
  code, pre { font-family: var(--mono); font-size: .875em; overflow-wrap: anywhere; }
  :not(pre) > code { background: var(--accent-soft); color: var(--ink); padding: .12em .35em; border-radius: 4px; }
  pre { margin: 1rem 0 0; padding: 1rem; white-space: pre-wrap; background: var(--soft); border: 1px solid var(--line); border-radius: 10px; user-select: all; }
  .panel { margin-top: 1rem; padding: clamp(1rem, 3vw, 1.5rem); background: var(--surface); }
  .section { margin-top: 1.25rem; }
  .account-tabs { margin-top: 1.25rem; }
  .account-tabs [aria-current="page"] { border-color: var(--nc-accent-border); background: var(--accent-soft); color: var(--accent-hover); }
  .button.theme-toggle--light,
  [data-theme="dark"] .theme-toggle--dark { display: none; }
  [data-theme="dark"] .theme-toggle--light { display: inline-flex; }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) .theme-toggle--dark { display: none; }
    :root:not([data-theme]) .theme-toggle--light { display: inline-flex; }
  }
  .notice { margin-top: 1rem; padding: .75rem 1rem; border: 1px solid var(--nc-accent-border); border-radius: 10px; background: var(--accent-soft); color: var(--ink); font-size: .9rem; }
  .notice--error { border-color: var(--nc-danger-border); background: var(--danger-soft); color: var(--danger); }
  .notice--success { border-color: var(--nc-success-border); background: var(--nc-success-soft); color: var(--nc-success); }
  .actions, .navigation { display: flex; flex-wrap: wrap; align-items: center; gap: .625rem; }
  .actions { margin-top: 1.375rem; }
  .button { display: inline-flex; align-items: center; justify-content: center; max-width: 100%; min-height: 42px; padding: .5rem .9rem; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); font: 650 .875rem/1.3 var(--sans); text-align: center; text-decoration: none; cursor: pointer; }
  .button:hover { border-color: var(--nc-border-strong); background: var(--soft); }
  .button--primary { border-color: var(--accent); background: var(--accent); color: var(--nc-accent-ink); }
  .button--primary:hover { border-color: var(--accent-hover); background: var(--accent-hover); }
  .button--danger { border-color: var(--nc-danger-border); color: var(--danger); }
  .button--danger:hover { border-color: var(--nc-danger-hover); background: var(--danger-soft); }
  .button--quiet { border-color: transparent; background: transparent; color: var(--muted); }
  .button--quiet:hover { border-color: var(--line); color: var(--ink); }
  .field { display: grid; min-width: 0; gap: .375rem; color: var(--ink); font-weight: 650; }
  .field input, .field select { width: 100%; min-height: 44px; padding: .55rem .75rem; border: 1px solid var(--nc-border-strong); border-radius: 8px; background: var(--surface); color: var(--ink); font: inherit; }
  .field select { cursor: pointer; }
  .field .device-code { font: 650 1.125rem/1.4 var(--mono); letter-spacing: .1em; text-transform: uppercase; }
  .device-code::placeholder { color: var(--muted); font-weight: 400; }
  .form-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: .625rem; margin-top: 1rem; }
  .form-row .button { min-height: 44px; }
  .form-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 19rem); align-items: end; gap: .75rem; margin-top: 1rem; }
  .preset-bar { display: flex; flex-wrap: wrap; align-items: stretch; gap: .5rem; margin-top: .875rem; }
  .preset-pill { display: inline-flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: .125rem; padding: .5rem .8rem; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); color: var(--ink); font: 650 .8125rem/1.25 var(--sans); text-decoration: none; cursor: pointer; transition: border-color .12s, background .12s; }
  .preset-pill span { color: var(--muted); font-size: .75rem; font-weight: 400; }
  .preset-pill:hover { border-color: var(--accent); background: var(--soft); }
  .preset-pill--active, .preset-pill[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-hover); }
  .preset-pill--quiet { border-style: dashed; color: var(--muted); }
  .key-card { margin-top: 1.25rem; padding: 1.125rem; border: 1px solid var(--line); border-radius: 12px; background: var(--soft); }
  .key-card__label { display: flex; align-items: center; justify-content: space-between; gap: .5rem; font-size: .8125rem; font-weight: 650; color: var(--ink); }
  .key-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .5rem; margin-top: .5rem; align-items: stretch; }
  .key-input { width: 100%; min-width: 0; min-height: 44px; padding: .55rem .75rem; border: 1px solid var(--nc-border-strong); border-radius: 8px; background: var(--surface); color: var(--ink); font: 500 .8125rem/1.3 var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .button--copied, .button--copied:hover { border-color: var(--nc-success); background: var(--nc-success); color: var(--nc-success-ink); }
  .key-meta { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; margin-top: .75rem; font-size: .8125rem; color: var(--muted); }
  pre[data-test-id="identity-account-new-key"] { margin-top: .5rem; padding: .65rem .75rem; white-space: nowrap; overflow-x: auto; user-select: all; }
  .expiry-box { margin-top: 1.25rem; padding: 1rem; border: 1px solid var(--line); border-radius: 10px; background: var(--soft); }
  .expiry-box .hint { margin-top: .4rem; }
  .consent-picker [hidden] { display: none; }
  .consent-selected { display: grid; gap: .625rem; margin-top: 1rem; padding: .875rem; border: 1px solid var(--line); border-radius: 10px; background: var(--soft); }
  .consent-selected h3 { font-size: .875rem; }
  .consent-selected ul { display: flex; flex-wrap: wrap; gap: .5rem; margin: 0; padding: 0; list-style: none; }
  .consent-selected li { min-width: 0; }
  .consent-chip { display: grid; gap: .15rem; max-width: 100%; min-height: 40px; padding: .375rem .75rem; border: 1px solid var(--nc-accent-border); border-radius: 14px; background: var(--surface); color: var(--ink); font: 650 .8125rem/1.3 var(--sans); text-align: left; overflow-wrap: anywhere; cursor: pointer; }
  .consent-chip span { color: var(--muted); font-size: .75rem; font-weight: 500; }
  .consent-chip:hover { border-color: var(--accent); background: var(--accent-soft); }
  .consent-search { margin-top: 1rem; }
  .consent-search input { font-weight: 400; }
  .consent-projects { display: grid; gap: .625rem; margin-top: .875rem; }
  .consent-project { margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; }
  .consent-project summary { display: flex; width: 100%; min-height: 48px; align-items: center; gap: .625rem; padding: .65rem .875rem; color: var(--ink); list-style: none; overflow-wrap: anywhere; }
  .consent-project summary::-webkit-details-marker { display: none; }
  .consent-project summary::before { content: ''; flex: none; width: 6px; height: 6px; border: solid var(--muted); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
  .consent-project[open] summary::before { transform: rotate(45deg); }
  .consent-project summary:hover { color: var(--accent); }
  .consent-project summary .badge { flex: none; margin-inline-start: auto; background: var(--accent-soft); color: var(--nc-accent-hover); }
  .roles { display: grid; gap: .625rem; padding: .75rem; border-top: 1px solid var(--line); background: var(--soft); border-radius: 0 0 10px 10px; }
  .role { min-width: 0; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
  .consent-role-title { padding: .625rem 1rem; font-weight: 650; overflow-wrap: anywhere; }
  .choice { display: flex; align-items: start; gap: .75rem; min-height: 44px; padding: .65rem 1rem; cursor: pointer; overflow-wrap: anywhere; }
  .choice:hover { background: var(--soft); }
  .choice input { flex: 0 0 auto; width: 1.125rem; height: 1.125rem; margin: .18rem 0 0; accent-color: var(--accent); cursor: pointer; }
  .choice span { min-width: 0; }
  .choice strong { display: block; }
  .choice--role { padding-block: .8rem; border-radius: 10px 10px 0 0; }
  .choice--role strong { margin: .125rem 0; font-size: 1rem; }
  .choice--permission { padding-inline-start: 2rem; }
  .choice[data-consent-highlight] { box-shadow: inset 0 0 0 2px var(--nc-accent-border); background: var(--accent-soft); }
  .permissions { padding: 0; margin: 0; list-style: none; }
  .permissions li { border-top: 1px solid var(--line); }
  .permissions li:last-child label { border-radius: 0 0 10px 10px; }
  .permissions code { background: transparent; padding: 0; }
  .scope { display: block; color: var(--muted); font-size: .8125rem; }
  .section-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; }
  .section-header form { margin: 0; }
  .family-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; }
  .family-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: .5rem; margin-top: 1.25rem; }
  .family-actions form { margin: 0; }
  .grant-projects { display: grid; gap: .75rem; margin-top: .75rem; }
  .grant-project { padding: .625rem .75rem; border: 1px solid var(--line); border-radius: 8px; background: var(--soft); }
  .grant-project__name { font-size: .875rem; font-weight: 650; color: var(--ink); }
  .grant-project__list { display: flex; flex-wrap: wrap; gap: .375rem .5rem; margin: .45rem 0 0; padding: 0; list-style: none; }
  .grant-project__item { display: inline-flex; align-items: center; gap: .35rem; padding: .2rem .5rem; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); font-size: .8125rem; }
  .grant-project__item code { background: transparent; padding: 0; font-size: .8125rem; }
  .grant-project__scope { color: var(--muted); font-size: .75rem; }
  .badges { display: flex; flex-wrap: wrap; gap: .375rem; }
  .badge { border-radius: 5px; background: var(--soft); color: var(--muted); padding: .125rem .5rem; font-size: .8125rem; font-weight: 650; }
  .badge--current { background: var(--accent-soft); color: var(--nc-accent-hover); }
  .badge--active { background: var(--nc-success-soft); color: var(--nc-success); }
  .family-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: .75rem 1rem; margin: 1rem 0 0; }
  dt { color: var(--muted); font-size: .8125rem; }
  dd { margin: .15rem 0 0; font-size: .875rem; font-variant-numeric: tabular-nums; }
  details { margin-top: 1rem; padding-top: .75rem; border-top: 1px solid var(--line); }
  summary { width: fit-content; max-width: 100%; cursor: pointer; font-weight: 650; }
  .list { margin: .75rem 0 0; padding-inline-start: 1.25rem; overflow-wrap: anywhere; }
  .list li + li { margin-top: .375rem; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 30rem) {
    .form-row, .form-grid, .key-row { grid-template-columns: minmax(0, 1fr); }
    .choice--permission { padding-inline-start: 1.25rem; }
  }
`;
