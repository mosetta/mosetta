import { getLineInfo, parse } from 'acorn';

function memberName(node) {
  if (node?.type !== 'MemberExpression') return undefined;
  return node.computed ? node.property.value : node.property.name;
}

// Inspect the emitted ES modules, including imports that the compatibility plugin keeps
// external. Avoid matching comments, fixture strings or client code in source maps.
function inspect(source, allowed, runtime) {
  const findings = new Map();
  const stack = [parse(source, { ecmaVersion: 'latest', sourceType: 'module' })];
  while (stack.length) {
    const node = stack.pop();
    const specifier = node.source?.value;
    if (typeof specifier === 'string' && runtime.isDisallowedExternalImport(specifier, allowed)) {
      findings.set('DISALLOWED_IMPORT', { at: node.start, message: `Import "${specifier}" is outside the portable Node allowlist` });
    }
    if (node.type === 'MemberExpression' && memberName(node.object) === 'env' && node.object.object.name === 'process') {
      const key = memberName(node);
      if (typeof key === 'string' && key !== 'NODE_ENV') {
        findings.set('DISALLOWED_PROCESS_ENV', {
          at: node.start, message: `process.env.${key} cannot read the host environment. Use SECRETS_TOKEN for application secrets.`,
        });
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) stack.push(item);
      } else if (child?.type) stack.push(child);
    }
  }
  return Array.from(findings, ([code, issue]) => ({ code, message: issue.message, line: getLineInfo(source, issue.at).line }));
}

/** Reuse diagnostics only while the matching artifact belongs to the current build. */
export function devPreflight(runtime, limits) {
  const allowed = new Set(runtime.resolveIntersectionLimits(limits).allowedNodeBuiltins);
  let previous = new Map();
  return (files) => {
    const current = new Map();
    const warnings = [];
    for (const [path, source] of files) {
      if (!path.startsWith('private/') || !path.endsWith('.mjs') || typeof source !== 'string') continue;
      const issues = previous.get(source) ?? current.get(source) ?? inspect(source, allowed, runtime);
      current.set(source, issues);
      for (const { code, message, line } of issues) {
        if (code === 'DISALLOWED_IMPORT') throw new Error(`preflight [${code}] ${path}:${line} ${message}`);
        warnings.push({ code, message: `${path}:${line} ${message}` });
      }
    }
    previous = current;
    return warnings;
  };
}
