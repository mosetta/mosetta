// Oxlint JS plugin enforcing Mosetta-specific AST invariants.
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
  },
};
