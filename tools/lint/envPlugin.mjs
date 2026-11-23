// Oxlint JS plugin enforcing Mosetta-specific AST invariants.
const DO_TYPE_NAMES = new Set(['DurableObject', 'DurableObjectState', 'DurableObjectNamespace']);
const DO_METHOD_NAMES = new Set(['blockConcurrencyWhile', 'transactionSync', 'idFromName']);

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
  },
};
