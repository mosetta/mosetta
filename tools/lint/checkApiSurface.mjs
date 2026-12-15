#!/usr/bin/env node
/**
 * Layer 2 Author and Admin SDK API Surface Snapshot Generator & Checker (PM-0031).
 *
 * Uses the TypeScript Compiler API directly (zero extra npm dependencies) to generate
 * deterministic `.api.txt` snapshots for the frozen public Author and Admin SDK entrypoints,
 * excluding symbols marked `@internal`, plus the binary command contract of `@mosetta/cli`.
 *
 * Usage:
 *   node tools/lint/checkApiSurface.mjs            # verify snapshots (fails on any drift)
 *   node tools/lint/checkApiSurface.mjs --update   # intentionally update snapshots
 *   node tools/lint/checkApiSurface.mjs --summary  # print inventory and trimming stats
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const SNAPSHOT_DIR = path.join(HERE, 'api-snapshots');

/**
 * Frozen Tier 1 Author and Admin SDK entrypoints (semver 1.0 contract for external tile authors).
 * Everything else in Layer 2 (`@mosetta/server`, `@mosetta/stores`, `@mosetta/identity`,
 * `@mosetta/build`, `@mosetta/router`, `@mosetta/runtime/*`, `@mosetta/content` root,
 * and all `./internal` subpaths) is an internal host seam.
 */
export const AUTHOR_SDK_ENTRIES = [
  {
    id: 'mosetta-core',
    specifier: '@mosetta/core',
    packageDir: 'packages/core',
    entryFile: 'packages/core/src/core.ts',
    tsconfig: 'packages/core/tsconfig.json',
  },
  {
    id: 'mosetta-di',
    specifier: '@mosetta/di',
    packageDir: 'packages/di',
    entryFile: 'packages/di/src/di.ts',
    tsconfig: 'packages/di/tsconfig.json',
  },
  {
    id: 'mosetta-settings',
    specifier: '@mosetta/settings',
    packageDir: 'packages/settings',
    entryFile: 'packages/settings/src/settings.ts',
    tsconfig: 'packages/settings/tsconfig.json',
  },
  {
    id: 'mosetta-react',
    specifier: '@mosetta/react',
    packageDir: 'packages/react',
    entryFile: 'packages/react/src/react.ts',
    tsconfig: 'packages/react/tsconfig.json',
  },
  {
    id: 'mosetta-react--editor',
    specifier: '@mosetta/react/editor',
    packageDir: 'packages/react',
    entryFile: 'packages/react/src/editor.ts',
    tsconfig: 'packages/react/tsconfig.json',
  },
  {
    id: 'mosetta-react--server-action',
    specifier: '@mosetta/react/server-action',
    packageDir: 'packages/react',
    entryFile: 'packages/react/src/serverAction.ts',
    tsconfig: 'packages/react/tsconfig.json',
  },
  {
    id: 'mosetta-react--start',
    specifier: '@mosetta/react/start',
    packageDir: 'packages/react',
    entryFile: 'packages/react/src/start.ts',
    tsconfig: 'packages/react/tsconfig.json',
  },
  {
    id: 'mosetta-server-action--admin',
    specifier: '@mosetta/server-action/admin',
    packageDir: 'packages/server-action',
    entryFile: 'packages/server-action/src/admin.ts',
    tsconfig: 'packages/server-action/tsconfig.json',
  },
  {
    id: 'mosetta-server-action--core',
    specifier: '@mosetta/server-action/core',
    packageDir: 'packages/server-action',
    entryFile: 'packages/server-action/src/core/core.ts',
    tsconfig: 'packages/server-action/tsconfig.json',
  },
  {
    id: 'mosetta-server-action--server',
    specifier: '@mosetta/server-action/server',
    packageDir: 'packages/server-action',
    entryFile: 'packages/server-action/src/server/server.ts',
    tsconfig: 'packages/server-action/tsconfig.json',
  },
  {
    id: 'mosetta-content--i18n',
    specifier: '@mosetta/content/i18n',
    packageDir: 'packages/content',
    entryFile: 'packages/content/src/i18n.ts',
    tsconfig: 'packages/content/tsconfig.json',
  },
  {
    id: 'mosetta-testing',
    specifier: '@mosetta/testing',
    packageDir: 'packages/testing',
    entryFile: 'packages/testing/src/testing.ts',
    tsconfig: 'packages/testing/tsconfig.json',
  },
];

const REMOVED_DOC_SYMBOLS = [
  '__createSyntheticServerActionToken',
  '__createSyntheticServerEndpointToken',
  'EXECUTION_ENV_TOKEN',
  'SSR_ACTION_RECORDER_TOKEN',
];

const INTERNAL_TAG_RE = /@internal\b/;

function hasInternalTagOnNode(node) {
  if (!node) return false;
  const tags = ts.getJSDocTags(node);
  if (tags.some((t) => t.tagName.text === 'internal')) return true;
  const sf = node.getSourceFile?.();
  if (!sf) return false;
  const fullText = sf.getFullText();
  const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart()) ?? [];
  for (const r of ranges) {
    const comment = fullText.slice(r.pos, r.end);
    if (INTERNAL_TAG_RE.test(comment)) return true;
  }
  return false;
}

function collectInternalExportNamesFromEntry(entrySourceFile, checker) {
  const internalNames = new Set();
  for (const stmt of entrySourceFile.statements) {
    if (!ts.isExportDeclaration(stmt)) continue;
    const stmtInternal = hasInternalTagOnNode(stmt);
    if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (stmtInternal || hasInternalTagOnNode(spec)) {
          internalNames.add(spec.name.text);
        }
      }
    } else if (!stmt.exportClause && stmtInternal && stmt.moduleSpecifier) {
      const modSym = checker.getSymbolAtLocation(stmt.moduleSpecifier);
      if (modSym) {
        for (const exp of checker.getExportsOfModule(modSym)) {
          internalNames.add(exp.getName());
        }
      }
    }
  }
  return internalNames;
}

function isSymbolInternal(symbol, resolved, entryInternalNames) {
  if (entryInternalNames.has(symbol.getName())) return true;
  const checkDecls = (sym) => {
    for (const decl of sym?.getDeclarations?.() ?? []) {
      if (hasInternalTagOnNode(decl)) return true;
      if (decl.parent && ts.isVariableDeclarationList(decl.parent) && decl.parent.parent && hasInternalTagOnNode(decl.parent.parent)) {
        return true;
      }
      if (decl.parent && ts.isNamedExports(decl.parent) && decl.parent.parent && hasInternalTagOnNode(decl.parent.parent)) {
        return true;
      }
    }
    return false;
  };
  return checkDecls(symbol) || checkDecls(resolved);
}

function normalizeTypeString(text) {
  return text
    .replaceAll(REPO_ROOT, '<repo>')
    .replace(/import\(["'][^"']*\/node_modules\/(?:\.pnpm\/[^"']*\/node_modules\/)?([^"']+)["']\)/g, 'import("$1")')
    .replace(/import\(["']<repo>\/packages\/([^/"']+)\/src\/[^"']+["']\)/g, 'import("@mosetta/$1")')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

const TYPE_FLAGS = ts.TypeFormatFlags.NoTruncation
  | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
  | ts.TypeFormatFlags.InTypeAlias;

function formatTypeParams(decl, checker) {
  const params = decl?.typeParameters;
  if (!params || !params.length) return '';
  const parts = params.map((p) => {
    let s = p.name.text;
    if (p.constraint) s += ` extends ${normalizeTypeString(p.constraint.getText())}`;
    if (p.default) s += ` = ${normalizeTypeString(p.default.getText())}`;
    return s;
  });
  return `<${parts.join(', ')}>`;
}

function formatSignature(sig, checker, enclosing) {
  return normalizeTypeString(checker.signatureToString(sig, enclosing, TYPE_FLAGS));
}

function isPublicMember(member) {
  const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
  if (mods?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword)) {
    return false;
  }
  if (hasInternalTagOnNode(member)) return false;
  return true;
}

function formatClassMembers(decl, checker) {
  const lines = [];
  for (const member of decl.members) {
    if (!isPublicMember(member)) continue;
    if (ts.isConstructorDeclaration(member)) {
      const sig = checker.getSignatureFromDeclaration(member);
      if (sig) lines.push(`  constructor${formatSignature(sig, checker, member).replace(/^(\([^)]*\)):\s*.*$/, '$1')};`);
      continue;
    }
    if (!member.name) continue;
    const isStatic = (ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined)
      ?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ?? false;
    const isReadonly = (ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined)
      ?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword) ?? false;
    const isAbstract = (ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined)
      ?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword) ?? false;
    const prefix = `${isAbstract ? 'abstract ' : ''}${isStatic ? 'static ' : ''}${isReadonly ? 'readonly ' : ''}`;
    const nameText = normalizeTypeString(member.name.getText());
    if (ts.isMethodDeclaration(member) || ts.isMethodSignature(member)) {
      const sig = checker.getSignatureFromDeclaration(member);
      const q = member.questionToken ? '?' : '';
      if (sig) lines.push(`  ${prefix}${nameText}${q}${formatSignature(sig, checker, member)};`);
    } else if (ts.isGetAccessorDeclaration(member)) {
      const type = checker.getTypeAtLocation(member);
      lines.push(`  ${prefix}get ${nameText}(): ${normalizeTypeString(checker.typeToString(type, member, TYPE_FLAGS))};`);
    } else if (ts.isPropertyDeclaration(member) || ts.isPropertySignature(member)) {
      const type = checker.getTypeAtLocation(member);
      const q = member.questionToken ? '?' : '';
      lines.push(`  ${prefix}${nameText}${q}: ${normalizeTypeString(checker.typeToString(type, member, TYPE_FLAGS))};`);
    }
  }
  return [...new Set(lines)].sort();
}

function formatInterfaceMembers(decl, checker) {
  const lines = [];
  for (const member of decl.members) {
    if (hasInternalTagOnNode(member)) continue;
    if (ts.isIndexSignatureDeclaration(member)) {
      lines.push(`  ${normalizeTypeString(member.getText())}`);
      continue;
    }
    if (ts.isCallSignatureDeclaration(member)) {
      const sig = checker.getSignatureFromDeclaration(member);
      if (sig) lines.push(`  ${formatSignature(sig, checker, member)};`);
      continue;
    }
    if (!member.name) continue;
    const isReadonly = (ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined)
      ?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword) ?? false;
    const prefix = isReadonly ? 'readonly ' : '';
    const nameText = normalizeTypeString(member.name.getText());
    const q = member.questionToken ? '?' : '';
    if (ts.isMethodSignature(member)) {
      const sig = checker.getSignatureFromDeclaration(member);
      if (sig) lines.push(`  ${prefix}${nameText}${q}${formatSignature(sig, checker, member)};`);
    } else if (ts.isPropertySignature(member)) {
      const type = checker.getTypeAtLocation(member);
      lines.push(`  ${prefix}${nameText}${q}: ${normalizeTypeString(checker.typeToString(type, member, TYPE_FLAGS))};`);
    }
  }
  return [...new Set(lines)].sort();
}

function formatExportedSymbol(exportName, resolved, checker, entrySourceFile) {
  const decls = resolved.getDeclarations() ?? [];
  const primary = decls[0];
  if (!primary) {
    const type = checker.getTypeOfSymbolAtLocation(resolved, entrySourceFile);
    return [`export declare const ${exportName}: ${normalizeTypeString(checker.typeToString(type, entrySourceFile, TYPE_FLAGS))};`];
  }

  // Class
  const classDecl = decls.find((d) => ts.isClassDeclaration(d));
  if (classDecl) {
    const isAbstract = (ts.canHaveModifiers(classDecl) ? ts.getModifiers(classDecl) : undefined)
      ?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword) ?? false;
    const tp = formatTypeParams(classDecl, checker);
    const heritage = classDecl.heritageClauses
      ? ` ${classDecl.heritageClauses.map((h) => normalizeTypeString(h.getText())).join(' ')}`
      : '';
    const members = formatClassMembers(classDecl, checker);
    if (!members.length) {
      return [`export declare ${isAbstract ? 'abstract ' : ''}class ${exportName}${tp}${heritage} {}`];
    }
    return [
      `export declare ${isAbstract ? 'abstract ' : ''}class ${exportName}${tp}${heritage} {`,
      ...members,
      '}',
    ];
  }

  // Interface
  const ifaceDecls = decls.filter((d) => ts.isInterfaceDeclaration(d));
  if (ifaceDecls.length > 0) {
    const first = ifaceDecls[0];
    const tp = formatTypeParams(first, checker);
    const heritage = first.heritageClauses
      ? ` ${first.heritageClauses.map((h) => normalizeTypeString(h.getText())).join(' ')}`
      : '';
    const members = [...new Set(ifaceDecls.flatMap((d) => formatInterfaceMembers(d, checker)))].sort();
    if (!members.length) {
      return [`export interface ${exportName}${tp}${heritage} {}`];
    }
    return [
      `export interface ${exportName}${tp}${heritage} {`,
      ...members,
      '}',
    ];
  }

  // Enum
  const enumDecl = decls.find((d) => ts.isEnumDeclaration(d));
  if (enumDecl) {
    const members = enumDecl.members.map((m) => {
      const mName = normalizeTypeString(m.name.getText());
      const val = checker.getConstantValue(m);
      return val !== undefined ? `  ${mName} = ${JSON.stringify(val)},` : `  ${mName},`;
    });
    return [`export declare enum ${exportName} {`, ...members, '}'];
  }

  // Type alias
  const typeAlias = decls.find((d) => ts.isTypeAliasDeclaration(d));
  if (typeAlias) {
    const tp = formatTypeParams(typeAlias, checker);
    const rhs = normalizeTypeString(typeAlias.type.getText());
    return [`export type ${exportName}${tp} = ${rhs};`];
  }

  // Function (including overloads)
  const fnDecls = decls.filter((d) => ts.isFunctionDeclaration(d));
  if (fnDecls.length > 0) {
    const sigDecls = fnDecls.length > 1 ? fnDecls.filter((d) => !d.body) : fnDecls;
    const effective = sigDecls.length > 0 ? sigDecls : fnDecls;
    const lines = [];
    for (const fn of effective) {
      const sig = checker.getSignatureFromDeclaration(fn);
      if (sig) lines.push(`export declare function ${exportName}${formatSignature(sig, checker, fn)};`);
    }
    return lines.length > 0 ? lines : [`export declare function ${exportName}(...args: unknown[]): unknown;`];
  }

  // Variable / const / namespace
  const type = checker.getTypeOfSymbolAtLocation(resolved, primary);
  const typeStr = normalizeTypeString(checker.typeToString(type, primary, TYPE_FLAGS));
  return [`export declare const ${exportName}: ${typeStr};`];
}

function buildProgramForConfig(tsconfigRel) {
  const tsconfigAbs = path.join(REPO_ROOT, tsconfigRel);
  const readRes = ts.readConfigFile(tsconfigAbs, ts.sys.readFile);
  if (readRes.error) {
    throw new Error(`Failed to read ${tsconfigRel}: ${ts.flattenDiagnosticMessageText(readRes.error.messageText, '\n')}`);
  }
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, path.dirname(tsconfigAbs));
  return ts.createProgram({
    rootNames: parsed.fileNames,
    options: { ...parsed.options, noEmit: true },
  });
}

function extractTsEntrySnapshot(entry, programCache) {
  let program = programCache.get(entry.tsconfig);
  if (!program) {
    program = buildProgramForConfig(entry.tsconfig);
    programCache.set(entry.tsconfig, program);
  }
  const checker = program.getTypeChecker();
  const absEntry = path.join(REPO_ROOT, entry.entryFile);
  const sourceFile = program.getSourceFile(absEntry);
  if (!sourceFile) {
    throw new Error(`Entry source file not found in TS program: ${entry.entryFile}`);
  }
  const modSym = checker.getSymbolAtLocation(sourceFile);
  if (!modSym) {
    throw new Error(`Could not resolve module symbol for ${entry.entryFile}`);
  }

  const entryInternalNames = collectInternalExportNamesFromEntry(sourceFile, checker);
  const exports = checker.getExportsOfModule(modSym).sort((a, b) => a.getName().localeCompare(b.getName()));

  const publicBlocks = [];
  let internalCount = 0;
  for (const sym of exports) {
    const resolved = (sym.flags & ts.SymbolFlags.Alias) !== 0
      ? checker.getAliasedSymbol(sym)
      : sym;
    if (isSymbolInternal(sym, resolved, entryInternalNames)) {
      internalCount++;
      continue;
    }
    const lines = formatExportedSymbol(sym.getName(), resolved, checker, sourceFile);
    publicBlocks.push(lines.join('\n'));
  }

  const header = [
    `// ${entry.specifier.endsWith('/admin') ? 'Admin' : 'Author'} SDK API Snapshot — ${entry.specifier}`,
    `// Frozen public surface (${publicBlocks.length} public exports; ${internalCount} @internal excluded)`,
    `// Regenerate intentionally with: pnpm api:update`,
    '',
  ].join('\n');

  return {
    id: entry.id,
    specifier: entry.specifier,
    publicCount: publicBlocks.length,
    internalCount,
    content: `${header}${publicBlocks.join('\n')}\n`,
  };
}

function extractCliSnapshot() {
  const cliBin = path.join(REPO_ROOT, 'packages/cli/bin/mosetta.mjs');
  const src = fs.readFileSync(cliBin, 'utf8');
  const commands = [];
  const caseRe = /^\s*case\s+'([a-z][a-z0-9-]*)':/gm;
  let match;
  while ((match = caseRe.exec(src)) !== null) {
    commands.push(match[1]);
  }
  const sorted = [...new Set(commands)].sort();
  const lines = [
    '// Author SDK API Snapshot — @mosetta/cli (binary command contract)',
    `// Frozen public CLI subcommands (${sorted.length} commands)`,
    '// Regenerate intentionally with: pnpm api:update',
    '',
    ...sorted.map((cmd) => `command mosetta ${cmd}`),
    '',
  ];
  return {
    id: 'mosetta-cli',
    specifier: '@mosetta/cli',
    publicCount: sorted.length,
    internalCount: 0,
    content: lines.join('\n'),
  };
}

function checkDocsAlignment() {
  const errors = [];
  const checkedPackages = [...new Set(AUTHOR_SDK_ENTRIES.map((e) => e.packageDir))];
  for (const pkgDir of checkedPackages) {
    const srcRoot = path.join(REPO_ROOT, pkgDir, 'src');
    let hasDocTag = false;
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(?:ts|tsx|mjs|js)$/.test(ent.name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (/\/\*\*[\s\S]*?@doc\b/.test(text)) hasDocTag = true;
        // Check that @doc comments do not reference removed synthetic/internal symbols
        const docBlocks = text.match(/\/\*\*[\s\S]*?\*\//g) ?? [];
        for (const block of docBlocks) {
          if (!/@(?:doc|topic|howto|example|pitfall)\b/.test(block)) continue;
          for (const removed of REMOVED_DOC_SYMBOLS) {
            if (block.includes(removed)) {
              errors.push(`${path.relative(REPO_ROOT, full)}: @doc block references removed internal symbol "${removed}"`);
            }
          }
        }
      }
    };
    walk(srcRoot);
    if (!hasDocTag) {
      errors.push(`${pkgDir}: missing @doc block for Author and Admin SDK package`);
    }
  }
  return errors;
}

function formatLineDiff(expected, actual, maxLines = 40) {
  const expLines = expected.split('\n');
  const actLines = actual.split('\n');
  const expSet = new Set(expLines);
  const actSet = new Set(actLines);
  const out = [];
  for (const l of expLines) {
    if (!actSet.has(l)) out.push(`- ${l}`);
  }
  for (const l of actLines) {
    if (!expSet.has(l)) out.push(`+ ${l}`);
  }
  if (out.length > maxLines) {
    return `${out.slice(0, maxLines).join('\n')}\n... (${out.length - maxLines} more diff lines)`;
  }
  return out.join('\n');
}

export function generateAllSnapshots() {
  const programCache = new Map();
  const results = [];
  for (const entry of AUTHOR_SDK_ENTRIES) {
    results.push(extractTsEntrySnapshot(entry, programCache));
  }
  results.push(extractCliSnapshot());
  return results;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const update = args.has('--update');
  const summary = args.has('--summary');

  const snapshots = generateAllSnapshots();
  const docErrors = checkDocsAlignment();

  if (summary) {
    let totalPublic = 0;
    let totalInternal = 0;
    for (const s of snapshots) {
      totalPublic += s.publicCount;
      totalInternal += s.internalCount;
      console.log(`  ${s.specifier.padEnd(32)} public=${String(s.publicCount).padStart(3)}  @internal=${String(s.internalCount).padStart(3)}`);
    }
    console.log(`Total Author and Admin SDK (${snapshots.length} entrypoints): ${totalPublic} public exports, ${totalInternal} @internal excluded.`);
  }

  if (update) {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
    const expectedFiles = new Set();
    for (const snap of snapshots) {
      const fileName = `${snap.id}.api.txt`;
      expectedFiles.add(fileName);
      fs.writeFileSync(path.join(SNAPSHOT_DIR, fileName), snap.content, 'utf8');
    }
    for (const existing of fs.readdirSync(SNAPSHOT_DIR)) {
      if (existing.endsWith('.api.txt') && !expectedFiles.has(existing)) {
        fs.unlinkSync(path.join(SNAPSHOT_DIR, existing));
      }
    }
    console.log(`api-surface: updated ${snapshots.length} Author and Admin SDK snapshot(s) in tools/lint/api-snapshots/`);
    if (docErrors.length > 0) {
      for (const err of docErrors) console.error(`api-surface [doc]: ${err}`);
      process.exit(1);
    }
    return;
  }

  const failures = [];
  if (!fs.existsSync(SNAPSHOT_DIR)) {
    failures.push('tools/lint/api-snapshots/ directory is missing — run "pnpm api:update"');
  } else {
    const expectedFiles = new Set();
    for (const snap of snapshots) {
      const fileName = `${snap.id}.api.txt`;
      expectedFiles.add(fileName);
      const snapPath = path.join(SNAPSHOT_DIR, fileName);
      if (!fs.existsSync(snapPath)) {
        failures.push(`Missing snapshot ${fileName} for ${snap.specifier}`);
        continue;
      }
      const saved = fs.readFileSync(snapPath, 'utf8');
      if (saved !== snap.content) {
        failures.push(
          `API surface drift in ${snap.specifier} (${fileName}):\n${formatLineDiff(saved, snap.content)}`,
        );
      }
    }
    for (const existing of fs.readdirSync(SNAPSHOT_DIR)) {
      if (existing.endsWith('.api.txt') && !expectedFiles.has(existing)) {
        failures.push(`Stale snapshot file tools/lint/api-snapshots/${existing}`);
      }
    }
  }

  for (const err of docErrors) {
    failures.push(`@doc alignment: ${err}`);
  }

  if (failures.length > 0) {
    console.error(`api-surface: ${failures.length} check(s) failed:`);
    for (const f of failures) console.error(`\n${f}`);
    console.error('\nIf this public Author and Admin SDK change is intentional, run: pnpm api:update');
    process.exit(1);
  }

  const totalPublic = snapshots.reduce((sum, s) => sum + s.publicCount, 0);
  const totalInternal = snapshots.reduce((sum, s) => sum + s.internalCount, 0);
  console.log(`api-surface: OK (${snapshots.length} Author and Admin SDK entrypoints, ${totalPublic} frozen public exports, ${totalInternal} @internal excluded)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
