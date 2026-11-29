// Oxlint JS plugin enforcing Mosetta-specific architectural and quality AST invariants.
const DO_TYPE_NAMES = new Set(['DurableObject', 'DurableObjectState', 'DurableObjectNamespace']);
const DO_METHOD_NAMES = new Set(['blockConcurrencyWhile', 'transactionSync', 'idFromName']);
const RAW_ERROR_CONSTRUCTORS = new Set(['Error', 'TypeError', 'RangeError']);

function hasThrowOrErrorHandling(node) {
  let found = false;
  const seen = new Set();

  function walk(current) {
    if (!current || typeof current !== 'object' || found || seen.has(current)) return;
    seen.add(current);
    if (current.type === 'ThrowStatement') {
      found = true;
      return;
    }
    if (
      current.type === 'CallExpression'
      && current.callee?.type === 'MemberExpression'
      && current.callee.object?.type === 'Identifier'
      && (current.callee.object.name === 'Errors' || current.callee.object.name === 'ErrorGate')
    ) {
      found = true;
      return;
    }
    for (const [key, value] of Object.entries(current)) {
      if (key === 'parent' || key === 'loc' || key === 'range') continue;
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        walk(value);
      }
    }
  }

  walk(node);
  return found;
}

export default {
  meta: { name: 'mosetta' },
  rules: {
    'no-worker-env': {
      meta: {
        type: 'problem',
        docs: { description: 'Read the Worker environment in a configuration adapter — features consume its config and ports.' },
        schema: [],
      },
      create(context) {
        if (context.filename?.endsWith('.d.ts')) return {};
        return {
          MemberExpression(node) {
            if (node.object?.type === 'Identifier' && node.object.name === 'env') {
              context.report({
                node,
                message: 'read the Worker environment in a configuration adapter — features consume its config and ports',
              });
            }
          },
        };
      },
    },
    'no-durable-object-api': {
      meta: {
        type: 'problem',
        docs: { description: 'Cloudflare Durable Object APIs belong strictly in Layer 1 adapters behind portable ports.' },
        schema: [],
      },
      create(context) {
        const message = 'Cloudflare Durable Object APIs belong strictly in Layer 1 adapters behind portable ports';
        return {
          Identifier(node) {
            if (DO_TYPE_NAMES.has(node.name)) {
              context.report({ node, message });
            }
          },
          MemberExpression(node) {
            if (!node.computed && node.property?.type === 'Identifier' && DO_METHOD_NAMES.has(node.property.name)) {
              context.report({ node: node.property, message });
            }
          },
          MethodDefinition(node) {
            if (!node.computed && node.key?.type === 'Identifier' && DO_METHOD_NAMES.has(node.key.name)) {
              context.report({ node: node.key, message });
            }
          },
          TSMethodSignature(node) {
            if (!node.computed && node.key?.type === 'Identifier' && DO_METHOD_NAMES.has(node.key.name)) {
              context.report({ node: node.key, message });
            }
          },
          TSPropertySignature(node) {
            if (!node.computed && node.key?.type === 'Identifier' && DO_METHOD_NAMES.has(node.key.name)) {
              context.report({ node: node.key, message });
            }
          },
        };
      },
    },
    'no-raw-error': {
      meta: {
        type: 'problem',
        docs: { description: 'Throw a domain AppError subclass instead of raw Error/TypeError/RangeError.' },
        schema: [],
      },
      create(context) {
        if (context.filename?.endsWith('.d.ts')) return {};
        return {
          NewExpression(node) {
            if (node.callee?.type === 'Identifier' && RAW_ERROR_CONSTRUCTORS.has(node.callee.name)) {
              context.report({
                node,
                message: `Do not construct raw ${node.callee.name} — throw a package-specific AppError subclass instead.`,
              });
            }
          },
        };
      },
    },
    'app-error-subclass': {
      meta: {
        type: 'problem',
        docs: { description: 'Custom error classes must extend AppError (or an AppError subclass), never bare Error.' },
        schema: [],
      },
      create(context) {
        function check(node) {
          if (node.superClass?.type !== 'Identifier' || node.superClass.name !== 'Error') return;
          if (node.id?.name === 'AppError') return;
          context.report({
            node: node.superClass,
            message: 'Custom error classes must extend AppError from @mosetta/core, not bare Error.',
          });
        }
        return {
          ClassDeclaration: check,
          ClassExpression: check,
        };
      },
    },
    'no-silent-catch': {
      meta: {
        type: 'problem',
        docs: { description: 'Every catch block must rethrow/wrap, normalize via Errors/ErrorGate, or document a safe fallback.' },
        schema: [],
      },
      create(context) {
        if (context.filename?.endsWith('.d.ts')) return {};
        return {
          CatchClause(node) {
            if (!node.body) return;
            if (hasThrowOrErrorHandling(node.body)) return;
            const text = context.sourceCode.getText(node.body);
            if (/\/\/\s*(safe|fallback):/i.test(text)) return;
            context.report({
              node,
              message: 'Catch block neither rethrows/handles via Errors/ErrorGate nor documents why ignoring/falling back is safe (add `// safe: ...` or `// fallback: ...`).',
            });
          },
        };
      },
    },
    'type-naming': {
      meta: {
        type: 'suggestion',
        docs: { description: 'Exported interfaces must start with I and exported type aliases must start with T.' },
        schema: [],
      },
      create(context) {
        if (context.filename?.endsWith('.d.ts')) return {};
        return {
          ExportNamedDeclaration(node) {
            const decl = node.declaration;
            if (!decl || !decl.id?.name) return;
            const name = decl.id.name;
            if (decl.type === 'TSInterfaceDeclaration' && !/^I[A-Z]/.test(name)) {
              context.report({
                node: decl.id,
                message: `Exported interface "${name}" must use the I-prefix convention (e.g. I${name}).`,
              });
            }
            if (decl.type === 'TSTypeAliasDeclaration' && !/^T[A-Z]/.test(name)) {
              context.report({
                node: decl.id,
                message: `Exported type alias "${name}" must use the T-prefix convention (e.g. T${name}).`,
              });
            }
          },
        };
      },
    },
  },
};
