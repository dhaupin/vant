import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  {
    ignores: ['bin/webhook.js', 'tests/tmp/vant-qc', 'web/*/dist', 'coverage', '**/node_modules/**'],
  },
  js.configs.recommended,
  {
    // Applies to every linted file; per-syntax blocks below override.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      'no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      'no-console': 'off',
      'no-empty': 'off',
      'no-case-declarations': 'off',
      'no-constant-condition': 'off',
      'no-useless-escape': 'off',
      'no-undef': 'off',
      'no-inner-declarations': 'off',
      'no-const-assign': 'off',
      'no-dupe-keys': 'off',
      'no-shadow-restricted-names': 'error',
      'no-redeclare': 'error',
      'no-unreachable': 'error',
      'no-prototype-builtins': 'error',
      'no-dupe-class-members': 'error',
      'no-control-regex': 'error',
      // New in eslint 10's recommended set; the tree predates them.
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      'no-constant-binary-expression': 'off',
    },
  },
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs' },
  },
  {
    files: ['packs/**/*.js', 'packs/**/*.mjs', 'web/home/**/*.js', 'web/home/**/*.mjs'],
    languageOptions: { sourceType: 'module' },
  },
  {
    files: ['web/**/*.ts', 'web/**/*.tsx'],
    plugins: { '@typescript-eslint': tsPlugin, 'react-hooks': reactHooks },
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'no-unused-vars': 'off',
      '@typescript-eslint/no-redeclare': 'warn',
      'no-redeclare': 'off',
    },
  },
];
