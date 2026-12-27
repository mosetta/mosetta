#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { importLocalSite, startDev } from '../src/dev.mjs';
import { initProject, parseInitArgs } from '../src/init.mjs';
import { initCi, parseCiArgs } from '../src/ci.mjs';
import { addTile, parseAddArgs } from '../src/add.mjs';
import { ejectWorkbench } from '../src/eject.mjs';
import { contentPull, contentPush, contentSummaryLines, parseContentArgs } from '../src/contentSync.mjs';
import { formatUpgradeSummary, parseUpgradeArgs, runUpgradeCommand } from '../src/upgrade.mjs';
import { releasedIdsOf, resolveAutoReleased, staticBuild } from '../src/staticBuild.mjs';
import { deploy } from '../src/deploy.mjs';
import { doctorLinesOf, parseDoctorArgs, runDoctor } from '../src/doctor.mjs';
import { formatOperatorGcLines, parseOperatorArgs, runOperatorGcCommand } from '../src/operatorGc.mjs';
import { logsLinesOf, parseLogsArgs, runLogs } from '../src/logs.mjs';
import { raiseVersion } from '../src/version.mjs';
import { forget, linkPublishTarget, login, loginTargetOf, publishTargetOf, tokenFor } from '../src/login.mjs';
import { isSiteUrl, parseSiteTargetUrl } from '../src/siteUrl.mjs';
import { apiOfCabinet, bridgeMcp } from '../src/mcp.mjs';
import { push } from '../src/push.mjs';
import { secretArgsOf, secretCommand, secretLinesOf } from '../src/secrets.mjs';
import { parseSiteArgs, siteCommand, siteSummaryLines } from '../src/site.mjs';
import {
  exportSiteCli,
  exportSummaryLines,
  importSiteCli,
  importSummaryLines,
  parseExportArgs,
  parseImportArgs,
} from '../src/portability.mjs';
import { runTypecheck } from '../src/typecheck.mjs';
import { NodeFileSystem, frameworkFileOf } from '@mosetta/build/node';
import { packageDirOf } from '@mosetta/build/packagesResolver';
import { loadEngine } from '../src/engineLoader.mjs';
import { sectionLog } from '../src/log.mjs';

const args = process.argv.slice(2);
const cmd = args[0];

const flag = (name) => args.includes(name);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};

const values = (name) => args.flatMap((word, index) => word === name && args[index + 1] ? [args[index + 1]] : []);

const publishOverrides = () => ({
  cabinet: opt('--cabinet', undefined),
  api: opt('--api', undefined),
  targetPath: opt('--target-path', undefined),
  project: opt('--project', opt('--site', undefined)),
  paletteId: opt('--palette-id', undefined),
  authOrigins: values('--auth-origin'),
});

const rawRoot = path.resolve(opt('--root', process.cwd()));
const root = (() => {
  try {
    return fs.realpathSync(rawRoot);
  } catch {
    return rawRoot;
  }
})();

// Binding the build to the environment happens HERE and only here: the builder itself has no
// defaults, otherwise a default silently drags node back into portable code.
//   fileSystem — where sources come from (one implementation so far: disk); the package resolver
//   is rebuilt BEFORE EVERY build iteration from the scanner catalog — inside dev/build
//   engine — what builds the module graph. ONE esbuild toolchain across environments: Node `esbuild`
//   locally and `esbuild-wasm` in browser/container builds, with byte-for-byte output parity.
//   Custom engine overrides can be supplied via `mosetta.engine.mjs` (see engineLoader.mjs).
const fileSystem = new NodeFileSystem();
// The directory GENERATED facets' imports (default ssr) resolve from: the @mosetta/build
// installation, where @mosetta/router, @mosetta/server and react are declared.
// Computed HERE and passed down — the builder must not derive its own location.
const frameworkDir = packageDirOf(fileSystem, frameworkFileOf('@mosetta/build'));
// only the commands that build need the engine — a wasm service left running keeps the others
// from exiting cleanly
const engine = cmd === 'build' || cmd === 'dev' || (cmd === 'push' && !flag('--no-build'))
  ? await loadEngine(root, { mode: cmd === 'dev' ? 'development' : 'production', log: flag('--json') ? () => undefined : sectionLog('cli') })
  : null;

switch (cmd) {
  case 'init': {
    try {
      const parsed = parseInitArgs(args);
      await initProject({ ...parsed, cwd: root });
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'add': {
    try {
      const parsed = parseAddArgs(args);
      await addTile(root, parsed);
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'eject': {
    try {
      await ejectWorkbench(root, { target: args[1], overwrite: flag('--overwrite') });
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'content': {
    try {
      const parsed = parseContentArgs(args);
      if (parsed.sub !== 'push' && parsed.sub !== 'pull') {
        throw new Error('content: use `mosetta content push` or `mosetta content pull`');
      }
      const log = sectionLog('content');
      const summary = parsed.sub === 'push'
        ? await contentPush(root, { ...parsed, log })
        : await contentPull(root, { ...parsed, log });
      for (const line of contentSummaryLines(parsed.sub, summary)) log(line);
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'upgrade': {
    try {
      const parsed = parseUpgradeArgs(args);
      const result = await runUpgradeCommand(root, parsed);
      if (parsed.json) {
        console.log(JSON.stringify(result));
      } else {
        for (const line of formatUpgradeSummary(parsed.action, result)) sectionLog('upgrade')(line);
      }
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'ci': {
    try {
      const parsed = parseCiArgs(args);
      if (parsed.sub !== 'init') {
        throw new Error('ci: use `mosetta ci init <github|gitlab>`');
      }
      await initCi(root, parsed);
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'build': {
    // types gate the PROD build only (dev stays fast): tsc --noEmit against the app tsconfig
    if (!flag('--no-typecheck') && !(await runTypecheck({ root }))) {
      sectionLog('cli')('build: type errors above — nothing emitted (--no-typecheck to bypass)');
      process.exit(1);
    }
    // build the deployable tile palette → <root>/dist (artifacts + pages→HTML + pages.json);
    // --released <descriptor url|file>: what is there already is not built (a project's palette
    // over the platform's tiles)
    const releasedFlag = opt('--released', undefined);
    let released = null;
    let auto = null;
    if (releasedFlag) {
      released = await releasedIdsOf(releasedFlag);
    } else if (!flag('--standalone') && !flag('--no-released')) {
      try {
        auto = await resolveAutoReleased(root, {
          target: opt('--target', 'default'),
          ...publishOverrides(),
          log: sectionLog('cli'),
        });
      } catch (e) {
        sectionLog('cli')(e.message);
        process.exit(1);
      }
      if (auto) {
        sectionLog('cli')(`build: reusing ${auto.ids.size} released id(s) from ${auto.source}`);
        released = auto.ids;
      }
    }
    const releasedSource = releasedFlag ?? auto?.source ?? null;
    const versionOverride = opt('--version', undefined) ?? (flag('--next-version') ? (auto?.nextVersion ?? null) : null);
    try {
      await staticBuild(root, {
        outDir: opt('--out', undefined),
        fileSystem,
        engine,
        frameworkDir,
        released,
        releasedSource,
        versionOverride,
        spa: flag('--spa'),
        showcase: !flag('--no-showcase'),
        tileHosts: values('--tile-host'),
      });
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'dev': {
    // one public port: `@mosetta/dev-runtime` holds render, static assets and the content channel
    // under the selected engine; node builds and watches files. `--port` picks the
    // address; a busy port is diagnosed at startup (most often a copy that survived a previous run).
    // in-memory build by default; --write (or --emit) mirrors the raw build to <root>/dist for inspection.
    const write = flag('--write') || flag('--emit');
    const port = Number(opt('--port', 3000));
    const runtime = flag('--runtime') ? opt('--runtime') ?? '' : undefined;
    const sandbox = flag('--sandbox') ? true : flag('--no-sandbox') ? false : 'auto';
    const site = opt('--site', undefined);
    const target = opt('--target', 'default');
    const cabinet = opt('--cabinet', undefined);
    const api = opt('--api', undefined);
    const offline = flag('--offline');
    const remoteWrite = flag('--remote-write');
    const localDb = flag('--local-db');
    const cacheDir = opt('--cache-dir', undefined);
    try {
      await startDev({
        root, port, runtime, sandbox, site, target, cabinet, api, offline, remoteWrite, localDb, cacheDir,
        write, open: flag('--open'), typecheck: !flag('--no-typecheck'), fileSystem, engine, frameworkDir,
      });
    } catch (error) {
      sectionLog('cli')(`dev: ${error.message}`);
      process.exitCode = 1;
    }
    break;
  }
  case 'deploy': {
    // the built distribution → the project's stores by the provider registry (S3-compatible:
    // R2, MinIO, …); --content seeds pages/prefabs/config.json without overwriting edits.
    // --target <name> picks <root>/.mosetta/providers.<name>.json (a stage beside prod); without
    // it — the default registry, never another installation by accident
    const target = opt('--target', undefined);
    if (target !== undefined && !/^[a-z0-9-]+$/.test(target)) {
      sectionLog('cli')(`deploy: --target "${target}" is not a name (a-z, 0-9, -)`);
      process.exitCode = 1;
      break;
    }
    try {
      const summary = await deploy(root, {
        registryFile: opt('--registry', target ? path.join(root, '.mosetta', `providers.${target}.json`) : undefined),
        content: flag('--content') || flag('--force-content'),
        forceContent: flag('--force-content'),
        contentOnly: flag('--content-only'),
        dryRun: flag('--dry-run'),
      });
      sectionLog('cli')(`deploy: ${JSON.stringify(summary)}`);
    } catch (e) {
      // a refused release is an answer, not a crash: said plainly, exit code set
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'push': {
    // the built distribution released THROUGH the platform's API: no store key here — the token
    // `mosetta login` kept, resolved from CLI flags > MOSETTA_* env > .mosetta/publish.json
    const asJson = flag('--json');
    const noBuild = flag('--no-build');
    const target = opt('--target', 'default');
    const overrides = publishOverrides();
    const buildFn = noBuild ? null : async ({ root: buildRoot, target: buildTarget, versionOverride, released: preResolved }) => {
      if (!flag('--no-typecheck') && !(await runTypecheck({ root: buildRoot }))) {
        throw new Error('push: type errors above — nothing pushed (--no-typecheck to bypass)');
      }
      let released = preResolved ?? null;
      if (!released && !flag('--standalone') && !flag('--no-released')) {
        const auto = await resolveAutoReleased(buildRoot, {
          target: buildTarget,
          ...overrides,
          log: asJson ? () => undefined : sectionLog('cli'),
        });
        if (auto) released = auto.ids;
      }
      await staticBuild(buildRoot, {
        fileSystem,
        engine,
        frameworkDir,
        released,
        versionOverride,
        quiet: asJson,
      });
    };
    try {
      const result = await push(root, {
        target,
        ...overrides,
        dryRun: flag('--dry-run'),
        check: flag('--check'),
        draft: flag('--draft'),
        allowBreaking: flag('--allow-breaking'),
        noBuild,
        json: asJson,
        note: opt('--note', null),
        channel: opt('--channel', null),
        source: opt('--source', null),
        title: opt('--title', null),
        url: opt('--url', null),
        buildFn,
      });
      if (asJson) {
        console.log(JSON.stringify(result));
      } else {
        sectionLog('cli')(`push: ${JSON.stringify(result)}`);
      }
    } catch (e) {
      if (asJson) {
        console.error(e.message);
      } else {
        sectionLog('cli')(e.message);
      }
      process.exitCode = 1;
    }
    break;
  }
  case 'link': {
    try {
      const target = opt('--target', 'default');
      const overrides = publishOverrides();
      const positionalSite = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
      const rawSite = positionalSite ?? overrides.project;
      const parsedUrl = isSiteUrl(rawSite) ? parseSiteTargetUrl(rawSite) : null;
      const { cabinet, api } = publishTargetOf(root, target, {
        ...overrides,
        ...(parsedUrl?.cabinet && !overrides.cabinet ? { cabinet: parsedUrl.cabinet } : {}),
        ...(parsedUrl?.api && !overrides.api ? { api: parsedUrl.api } : {}),
        defaultToCloud: true,
      });
      const linked = await linkPublishTarget({
        root,
        target,
        cabinet,
        api,
        site: parsedUrl ? parsedUrl.subdomain : rawSite,
        ...(parsedUrl ? { siteUrl: parsedUrl.siteOrigin } : {}),
        targetPath: overrides.targetPath,
        paletteId: overrides.paletteId,
        authOrigins: overrides.authOrigins,
        force: true,
        log: sectionLog('cli'),
      });
      if (!linked.linked) {
        throw new Error(`link: could not link targets.${target} (${linked.reason})`);
      }
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'login':
  case 'logout': {
    // a platform's token for this CLI: defaults to Mosetta Cloud (`https://platform.mosetta.org`),
    // or uses `--cabinet <origin>` / `.mosetta/publish.json` (`targets.<target>`). After sign-in, discovers
    // available sites and links `targets.<target>` in `.mosetta/publish.json` unless `--no-link` is passed.
    try {
      const target = opt('--target', 'default');
      const overrides = publishOverrides();
      if (cmd === 'login') {
        const { cabinet, api, authOrigins } = loginTargetOf(root, target, overrides);
        const signedIn = await login(cabinet, {
          api,
          authOrigins,
          allowOrigins: values('--allow-origin'),
          open: flag('--no-browser') ? () => undefined : undefined,
        });
        if (!flag('--no-link')) {
          await linkPublishTarget({
            root,
            target,
            cabinet,
            api: signedIn.api,
            site: overrides.project,
            targetPath: overrides.targetPath,
            paletteId: overrides.paletteId,
            authOrigins: overrides.authOrigins,
            log: sectionLog('cli'),
          });
        }
      } else {
        const { cabinet } = publishTargetOf(root, target, { ...overrides, defaultToCloud: true });
        sectionLog('cli')((await forget(cabinet)) ? `signed out of ${cabinet} here — revoke the program connection in Root to end it everywhere` : `not signed in to ${cabinet}`);
      }
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'mcp': {
    // the installation's MCP over stdio for an assistant, signed in with this CLI's own sign-in:
    // `claude mcp add mosetta -- mosetta mcp`, `--cabinet https://platform.mosetta.dev` for another
    // installation (or --target <name> of .mosetta/publish.json). stdout is JSON-RPC alone.
    const named = opt('--cabinet', undefined);
    const target = opt('--target', undefined);
    const where = named ? { cabinet: named } : target ? publishTargetOf(root, target) : { cabinet: 'https://platform.mosetta.org', api: 'https://api.mosetta.org' };
    const cabinet = new URL(where.cabinet).origin;
    const api = (opt('--api', undefined) ?? where.api ?? apiOfCabinet(cabinet)).replace(/\/+$/, '');
    await bridgeMcp({ api, token: async () => (await tokenFor(cabinet, { destination: api }))?.token ?? null, signIn: `mosetta login --cabinet ${cabinet}` });
    break;
  }
  case 'site': {
    try {
      const parsed = parseSiteArgs(args);
      const result = await siteCommand(root, parsed);
      for (const line of siteSummaryLines(result)) sectionLog('site')(line);
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'export': {
    try {
      const parsed = parseExportArgs(args);
      const result = await exportSiteCli(root, parsed);
      for (const line of exportSummaryLines(result)) sectionLog('export')(line);
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'import': {
    try {
      const parsed = parseImportArgs(args);
      if (flag('--local')) {
        if (!parsed.file || parsed.site || ['--site', '--cabinet', '--target'].some(flag)) {
          throw new Error('Use mosetta import <file.tar.gz> --local [--root <dir>]');
        }
        const result = await importLocalSite(root, parsed.file);
        const log = sectionLog('import');
        log(`${result.sourceSubdomain}: restored ${result.contentFilesRestored} content files and ${result.mediaFilesRestored} media files${result.appDatabaseRestored ? ', plus the app database' : ''}`);
        log(`mosetta dev serves the restored site from ${result.directory}`);
        break;
      }
      const result = await importSiteCli(root, parsed);
      for (const line of importSummaryLines(result)) sectionLog('import')(line);
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'secret': {
    // a site's secrets and settings from here, as its Secrets tab sets them: the value from standard
    // input (`< file`), never an argument; who sets is the token `mosetta login` kept — the site's
    // owner only
    try {
      const { sub, name, site, tile, scope, setting, local } = secretArgsOf(args);
      const done = await secretCommand(root, {
        sub,
        name,
        site,
        tile,
        scope,
        setting: Boolean(setting),
        local: Boolean(local),
        target: opt('--target', 'default'),
        cabinet: opt('--cabinet', undefined),
      });
      for (const line of secretLinesOf(done)) sectionLog('secret')(line);
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'doctor': {
    try {
      const parsed = parseDoctorArgs(args);
      const report = await runDoctor(root, parsed);
      if (parsed.json) {
        console.log(JSON.stringify(report));
      } else {
        for (const line of doctorLinesOf(report)) sectionLog('doctor')(line);
      }
      if (!report.ok) process.exitCode = 1;
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'logs': {
    try {
      const parsed = parseLogsArgs(args);
      if (parsed.help) {
        sectionLog('logs')('usage: mosetta logs [--site <url|subdomain>] [--trace <id>] [--level <level>] [--stage <stage>] [--q <expr>] [--limit <n>] [--tail] [--raw] [--json]');
        break;
      }
      const result = await runLogs(root, parsed);
      if (!parsed.tail) {
        if (parsed.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          for (const line of logsLinesOf(result, { raw: parsed.raw })) sectionLog('logs')(line);
        }
      }
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'operator': {
    try {
      const parsed = parseOperatorArgs(args);
      const result = await runOperatorGcCommand(root, parsed);
      if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        for (const line of formatOperatorGcLines(result)) sectionLog('operator')(line);
      }
    } catch (e) {
      sectionLog('cli')(e.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'version':
    // a deployed version never changes: a change ships under a new one — `mosetta version patch
    // --package @mosetta/ui-kit-react` raises it in the distribution's package.json
    try {
      raiseVersion(root, { target: opt('--package', undefined), level: args[1] });
    } catch (e) {
      sectionLog('cli')(`version: ${e.message}`);
      process.exitCode = 1;
    }
    break;
  default:
    sectionLog('cli')([
      'usage: mosetta <command> [options]',
      '',
      '  init [dir] [--template starter|blank|blog] [--site <url>] [--sandbox] [--ci github|gitlab|none] [--yes]',
      '      Scaffold a new Mosetta project (project-centric by default; link to a site URL or pass --sandbox for offline CI).',
      '  ci init <github|gitlab> [--branch <name>] [--pm pnpm|npm] [--overwrite]',
      '      Generate GitHub Actions or GitLab CI/CD templates for drafts, version checks, and releases.',
      '  dev [--root <dir>] [--port <n>] [--site <url>] [--remote-write] [--local-db] [--offline] [--runtime auto|workerd|node|native] [--sandbox | --no-sandbox] [--open] [--write] [--no-typecheck]',
      '      Start the local dev server over Capabilities HTTP API (*.read safety guard by default; --remote-write for staging; --local-db or --sandbox for local SQLite).',
      '  add tile <name> [--server] [--no-settings] [--no-ui] [--no-styles] [--no-test]',
      '      Generate a new portable tile under tiles/<name>/ with a starter test and register it in package.json#exports.',
      '  eject workbench [--overwrite]',
      '      Materialize an editable pages/workbench/ copy (locked: false).',
      '  build [--root <dir>] [--out <dir>] [--no-typecheck] [--version <X.Y.Z> | --next-version] [--target <name>] [--released <url|file> | --standalone] [--tile-host <[key=]url>] [--spa] [--no-showcase]',
      '      Build client and server tile distributions (or a client-only static SPA with --spa).',
      '  push [--target <name>] [--cabinet <origin>] [--api <origin>] [--target-path <path>] [--project <name>] [--palette-id <id>] [--auth-origin <origin>] [--no-build] [--check] [--dry-run] [--json] [--draft [--channel <slug>] [--source <kind>] [--title <text>] [--url <https>] [--note <words>]]',
      '      Build and publish a tile palette release or named draft channel through the platform API.',
      '  content <push|pull> [--site <name>] [--target <name>] [--publish] [--overwrite] [--dry-run]',
      '      Sync local pages/ and prefabs/ with a remote site via MCP.',
      '  upgrade <palette> [--to <version>] [--site <name>] [--apply] [--publish] [--rollback <batchId>]',
      '      Plan, apply, or roll back palette upgrades across site pages and prefabs.',
      '  operator gc [--dry-run | --apply] [--project <subdomain>] [--keep-revisions <n>] [--grace-hours <n>] [--api <origin>] [--json]',
      '      Run idempotent mark-and-sweep GC (dry-run by default; pass --apply to delete).',
      '  login [--cabinet <origin>] [--api <origin>] [--target <name>] [--project <name>] [--target-path <path>] [--palette-id <id>] [--auth-origin <origin>] [--no-link] [--no-browser]',
      '      Sign in (defaults to Mosetta Cloud) and link .mosetta/publish.json.',
      '  link [<site-url>] [--target <name>] [--cabinet <origin>] [--api <origin>] [--project <name>] [--target-path <path>] [--palette-id <id>] [--auth-origin <origin>]',
      '      Link or update a target in .mosetta/publish.json (accepts a full site URL like https://my-site.mosetta.link).',
      '  logout [--cabinet <origin> | --target <name>]',
      '      Remove the saved local CLI credential.',
      '  site <create <name>|list> [--cabinet <origin>] [--target <name>] [--no-link]',
      '      Create or list sites on your Mosetta installation.',
      '  export <site> [--out <file.tar.gz>] [--cabinet <url>] [--target <name>] [--root <dir>]',
      '      Export a site (content, media, app database) into a portable .tar.gz archive.',
      '  import <file.tar.gz> --site <site> [--cabinet <url>] [--target <name>] [--root <dir>]',
      '      Import a .tar.gz site archive into an existing target site.',
      '  import <file.tar.gz> --local [--root <dir>]',
      '      Restore a site into a local project profile used by mosetta dev.',
      '  deploy [--registry <file> | --target <name>] [--content|--force-content|--content-only] [--dry-run]',
      '      Deploy directly to S3-compatible stores.',
      '  mcp [--cabinet <origin> | --target <name>] [--api <origin>]',
      '      Bridge the platform MCP server over stdio.',
      '  secret <put|list|remove> [NAME] [--local] [--site <name>] [--tile <name> | --scope <path>] [--setting]',
      '      Manage site or local dev secrets and settings (value read from stdin).',
      '  doctor [--env <url>] [--root <dir>] [--target <name>] [--offline] [--json]',
      '      Check project config/build readiness or read-only environment readiness with --env <url>.',
      '  logs [--site <url|subdomain>] [--trace <id>] [--level <level>] [--stage <stage>] [--q <expr>] [--limit <n>] [--tail] [--raw] [--json]',
      '      Read or tail the development log buffer.',
      '  version <patch|minor|major> [--package <name>]',
      '      Bump the distribution version before a new release.',
    ].join('\n'));
}
