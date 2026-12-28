import { parse } from 'acorn';

/** Adapters without an esbuild metafile, and raw ESM passed to preflight, need a syntax-aware fallback. */
export function extractExternalSpecifiers(jsCode) {
  if (typeof jsCode !== 'string' || !jsCode) return [];
  const found = new Set();
  const stack = [parse(jsCode, { ecmaVersion: 'latest', sourceType: 'module' })];
  while (stack.length) {
    const node = stack.pop();
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration'
      || node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression') {
      const source = node.source;
      if (typeof source?.value === 'string') found.add(source.value);
      if (source?.type === 'TemplateLiteral' && !source.expressions.length) found.add(source.quasis[0].value.cooked);
    }
    for (const child of Object.values(node).reverse()) {
      if (Array.isArray(child)) {
        for (let i = child.length - 1; i >= 0; i--) {
          if (child[i]?.type) stack.push(child[i]);
        }
      } else if (child?.type) stack.push(child);
    }
  }
  return [...found];
}

/**
 * Only imports in emitted outputs matter. Inputs include resolved dependencies and
 * tree-shaken branches. Keep the compact list with the JS, never the whole metafile.
 * Custom hooks may add imports through banners, footers or onEnd after linking.
 */
export function emittedExternalImports(result, buildConfig) {
  const outputs = Object.values(result.metafile?.outputs ?? {});
  if (!outputs.length || outputs.some((file) => !Array.isArray(file.imports))) return undefined;
  const imports = new Set();
  for (const output of outputs) {
    for (const item of output.imports) {
      if (item.external) imports.add(item.path);
    }
  }
  if (buildConfig?.esbuildOptions || buildConfig?.plugins) {
    for (const file of result.outputFiles) {
      if (!file.path.endsWith('.map')) {
        for (const specifier of extractExternalSpecifiers(file.text)) imports.add(specifier);
      }
    }
  }
  return [...imports];
}
