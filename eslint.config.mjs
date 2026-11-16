import tseslint from 'typescript-eslint';
import jsonSchema from 'eslint-plugin-json-schema-validator';
import stylistic from '@stylistic/eslint-plugin';

const tsPlugin = {
  '@typescript-eslint': tseslint.plugin,
};
const tsParser = {
  parser: tseslint.parser,
};

const packageJsonSchema = {
  $id: 'https://example.com/schemas/monorepo-package.schema.json',
  type: 'object',
  additionalProperties: true,
  // exports is optional: packages without a public surface (unit-tests) do not carry it
  required: ['name', 'description'],
  properties: {
    main: false,
    name: {
      type: 'string',
      pattern: '^@mosetta\\/[^/]+$',
    },
    description: {
      type: 'string',
      minLength: 1,
    },
    type: {
      type: 'string',
      enum: ['commonjs', 'module'],
    },
    exports: {
      type: 'object',
      // '.' is optional: packages with subpaths only (server-action, server) are legitimate
      required: [],
      properties: {
        '.': {
          type: 'string',
        },
      },
    },
  },
};

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      // working copies of other sessions (git worktrees under .claude/, outside the repository's
      // history): their half-done work is not this tree's to lint
      '.claude/**',
      // a Next.js app's build output (tools/fluencypal-next-demo) — generated types included
      '**/.next/**',
      // the ROOT build dir specifically (like `/build` in .gitignore), not any `build/`:
      // a broad `**/build/**` silently excluded the whole @mosetta/build package from linting
      '/build/**',
      '**/*.config.js',
      '**/*.config.mjs',
    ],
  },

  ...jsonSchema.configs['flat/recommended'],
  {
    files: ['packages/**/package.json'],
    // fixtures are artificial mini-apps; the monorepo package schema does not apply to them
    ignores: ['packages/integration-tests/test/fixtures/**'],
    rules: {
      'json-schema-validator/no-invalid': ['error', {
        schemas: [{
          fileMatch: ['**/package.json'],
          schema: packageJsonSchema,
        }],
        mergeSchemas: false,
      }],
    },
  },

  // ====================================================================================
  // Block 1: FAST RULES (no type information)
  // Applies to ALL .ts and .tsx files.
  // ====================================================================================
  {
    files: ['**/*.ts', '**/*.tsx'],
    ignores: [],
    languageOptions: {
      ...tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      }
    },
    plugins: {
      ...tsPlugin,
      stylistic,
    },
    rules: {
      'stylistic/semi': ['error', 'always'],
      'stylistic/indent': ['error', 2,     {
        "ignoredNodes": [
          // "JSXElement *",
          // "JSXElement",
          "JSXAttribute",
          "JSXSpreadAttribute"
        ]
      }],
      'stylistic/quotes': ['error', 'single'],
      'stylistic/comma-dangle': ['error', 'always-multiline'],
      'stylistic/space-infix-ops': 'error',
      'stylistic/type-annotation-spacing': 'error',
      'stylistic/no-multi-spaces': 'error',
      'stylistic/space-before-blocks': 'error',
      'stylistic/spaced-comment': 'error',
      'stylistic/space-unary-ops': 'error',
      'stylistic/keyword-spacing': ['error'],
      'stylistic/key-spacing': ['error'],
      'stylistic/rest-spread-spacing': ["error", "never"],
      'stylistic/array-bracket-spacing': ["error", "never"],
      'stylistic/computed-property-spacing': ["error", "never"],
      'stylistic/object-curly-spacing': ["error", "always"],


      'stylistic/block-spacing': ['error'],
      'stylistic/brace-style': ['error'],
      'stylistic/comma-spacing': ['error'],
      'stylistic/comma-style': ['error'],
      'stylistic/semi-spacing': ['error'],
      'stylistic/semi-style': ['error'],


      'stylistic/padded-blocks': ['error', 'never'],
      'stylistic/lines-between-class-members': ['error'],
      'stylistic/linebreak-style': ['error'],
      'stylistic/eol-last': ['error'],
      'stylistic/quote-props': ['error', 'as-needed'],
      'stylistic/operator-linebreak': ['error', 'before'],
      'stylistic/implicit-arrow-linebreak': ['error', 'beside'],

      'stylistic/space-before-function-paren': ['error', {
        'anonymous': 'always',
        'named': 'never',
        'asyncArrow': 'always',
        'catch': 'always',
      }],

      'stylistic/jsx-first-prop-new-line': ['error', 'never'],
      'stylistic/jsx-indent-props': ['error', 'first'],
      'stylistic/jsx-closing-bracket-location': ['error', {
        selfClosing: 'after-props',
        nonEmpty: 'after-props',
      }],
      // 'stylistic/jsx-indent': ['error', 2],
      'stylistic/jsx-max-props-per-line': ['error', {
        maximum: 1,
      }],


      // --- ESLint Core Rules (fast, syntactic) ---

      'accessor-pairs': 'error',
      'array-callback-return': 'error',
      'constructor-super': 'error',
      'for-direction': 'error',
      'getter-return': 'error',
      'no-async-promise-executor': 'error',
      'no-await-in-loop': 'off', // deliberate project-wide opt-out
      'no-class-assign': 'error',
      'no-compare-neg-zero': 'error',
      'no-cond-assign': 'error',
      'no-const-assign': 'error',
      'no-constant-binary-expression': 'error',
      'no-constant-condition': 'error',
      'no-constructor-return': 'error',
      'no-control-regex': 'error',
      'no-debugger': 'error',
      'no-dupe-args': 'error',
      'no-dupe-class-members': 'error',
      'no-dupe-else-if': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-empty': 'error',
      'no-empty-character-class': 'error',
      'no-empty-pattern': 'error',
      'no-ex-assign': 'error',
      'no-extra-boolean-cast': 'error',
      'no-extra-semi': 'error',
      'no-fallthrough': 'error',
      'no-func-assign': 'error',
      'no-global-assign': 'error',
      'no-import-assign': 'error',
      'no-inner-declarations': 'error',
      'no-invalid-regexp': 'error',
      'no-irregular-whitespace': 'error',
      'no-loss-of-precision': 'error',
      'no-misleading-character-class': 'error',
      'no-new-symbol': 'error',
      'no-nonoctal-decimal-escape': 'error',
      'no-obj-calls': 'error',
      'no-prototype-builtins': 'error',
      'no-redeclare': 'off',
      'no-regex-spaces': 'error',
      'no-self-assign': 'error',
      'no-setter-return': 'error',
      'no-shadow-restricted-names': 'error',
      'no-sparse-arrays': 'error',
      'no-template-curly-in-string': 'error',
      'no-this-before-super': 'error',
      'no-undef': 'off',
      'no-unexpected-multiline': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-negation': 'error',
      'no-unsafe-optional-chaining': 'error',
      'no-unused-labels': 'error',
      'no-use-before-define': 'error',
      'no-useless-backreference': 'error',
      'require-yield': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
      // arrow helpers are the de-facto repo convention; only function expressions are banned
      'func-style': ['error', 'declaration', { allowArrowFunctions: true }],
      // deep nesting is fixed by extracting named functions, not by widening the limit
      'max-depth': ['error', 4],
      'max-nested-callbacks': ['error', 3],

      // --- TypeScript Rules (fast, no type information required) ---
      '@typescript-eslint/ban-ts-comment': 'error',
      'no-array-constructor': 'off',
      '@typescript-eslint/no-array-constructor': 'error',
      '@typescript-eslint/no-duplicate-enum-values': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-extra-non-null-assertion': 'error',
      '@typescript-eslint/no-misused-new': 'error',
      '@typescript-eslint/no-namespace': 'error',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
      '@typescript-eslint/no-require-imports': 'error',
      '@typescript-eslint/no-this-alias': 'error',
      '@typescript-eslint/no-unnecessary-type-constraint': 'error',
      '@typescript-eslint/no-unsafe-declaration-merging': 'error',
      'no-unused-expressions': 'off',
      '@typescript-eslint/no-unused-expressions': 'error',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', {
        'args': 'all',
        'argsIgnorePattern': '^_',
        'caughtErrors': 'all',
        'caughtErrorsIgnorePattern': '^_',
        'destructuredArrayIgnorePattern': '^_',
        'varsIgnorePattern': '^_',
        'ignoreRestSiblings': true,
      }],
      '@typescript-eslint/prefer-as-const': 'error',
      '@typescript-eslint/prefer-namespace-keyword': 'error',
      '@typescript-eslint/triple-slash-reference': 'error',
    },
  },

  // ====================================================================================
  // Block 2: SLOW RULES (with type information)
  // Applies only to source code where it actually matters.
  // ====================================================================================
  {
    files: [
      'packages/**/*.{ts,tsx}',
      'apps/**/*.{ts,tsx}',
    ],
    // fixtures and harness are built with esbuild; they do have the integration-tests tsconfig
    // (IDE + pnpm typecheck), but type-aware LINT is deliberately not applied — they are test
    // inputs, and slow type rules produce noise there, not protection
    ignores: ['packages/integration-tests/test/fixtures/**', 'packages/integration-tests/test/harness/**'],
    languageOptions: {
      ...tsParser,
      parserOptions: {
        project: true,
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    plugins: tsPlugin,
    rules: {
      // --- TypeScript Rules (type information required) ---
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/no-duplicate-type-constituents': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-for-in-array': 'error',
      'no-implied-eval': 'off',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/no-misused-promises': 'off', // deliberate project-wide opt-out
      '@typescript-eslint/no-redundant-type-constituents': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/no-unsafe-argument': 'off', // deliberate project-wide opt-out
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-enum-comparison': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      'no-throw-literal': 'off',
      '@typescript-eslint/only-throw-error': 'error',
      'prefer-promise-reject-errors': 'off',
      '@typescript-eslint/prefer-promise-reject-errors': 'error',
      'require-await': 'off',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/restrict-plus-operands': 'error',
      '@typescript-eslint/restrict-template-expressions': 'error',
      '@typescript-eslint/unbound-method': 'off',
    },
  },

  // Boundaries with foreign runtimes: TElement=any (react is a parameter), globalThis globals of
  // isolates and bootstrap. Any is deliberate here — the unsafe-* family would produce wall-to-wall
  // disable comments.
  {
    files: [
      'packages/server/src/ssr/ssr.ts',
      'packages/server/src/ssr/miniSystem.ts',
      'packages/runtime/src/bootstrap.ts',
    ],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-redundant-type-constituents': 'off',
    },
  },

  // Framework-agnostic invariant: core and runtime know nothing about react or the binding —
  // the "protocol vs react layer" boundary is enforced by lint, not by discipline.
  {
    files: ['packages/core/**/*.ts', 'packages/core/**/*.tsx', 'packages/runtime/**/*.ts', 'packages/runtime/**/*.js'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['react', 'react-dom', 'react-dom/*', 'react/*', '@mosetta/react', '@mosetta/react/*'],
          message: 'core/runtime are framework-agnostic: react lives in @mosetta/react.',
        }],
      }],
    },
  },

  // Invariant: the build core never touches the environment directly — everything goes through
  // the `BuildHost` port. Enforced by lint, not by discipline: a direct `node:fs` sneaks in
  // unnoticed and only surfaces inside an isolate. The allowed standard library (pure computation,
  // also present in workerd) is gathered in the single file `src/nodeApi.mjs`, where the rule is
  // disabled locally and the full exception list is visible.
  // The exception lives NOT here but as a targeted `eslint-disable` in `src/nodeApi.mjs` itself:
  // the allowlist stays where it lives, not in a config three screens away.
  {
    files: ['packages/build/**/*.mjs'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['node:*', 'fs', 'path', 'os', 'crypto', 'module', 'url', 'child_process', 'process'],
          message: '@mosetta/build is environment-agnostic: I/O and resolution go through the '
            + 'BuildHost port, the pure standard library through src/nodeApi.mjs.',
        }],
      }],
    },
  },

  // Unit tests call the untyped JS runtime (@mosetta/runtime) — the unsafe-* family flags any
  // coming from JSDoc types; unit correctness is held by the tsc gate and the asserts themselves.
  {
    // @mosetta/cloudflare: the Worker's env is read in ONE file — the project config is a single
    // object features consume, so the config's source can change (env → a host lookup) without
    // touching them. Any other `env.X` in the package is the portability leak this rule catches.
    files: ['packages/cloudflare/src/**/*.ts'],
    ignores: ['packages/cloudflare/src/hostConfig.ts', 'packages/cloudflare/src/workersAi.ts', 'packages/cloudflare/src/projectConfig.ts', 'packages/cloudflare/src/platformConfig.ts', 'packages/cloudflare/src/auth/authConfig.ts', 'packages/cloudflare/src/apiConfig.ts', 'packages/cloudflare/src/registryDatabase.ts', 'packages/cloudflare/src/identity/identityConfig.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[object.name="env"]',
          message: 'read the Worker env only in hostConfig.ts or projectConfig.ts — features consume the config object',
        },
      ],
    },
  },
  {
    files: ['packages/unit-tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];
