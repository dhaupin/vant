import js from '@eslint/js';
import react from 'eslint-plugin-react';

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs', '**/*.jsx'],
    plugins: { react },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      'no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      'react/jsx-uses-react': 'error',
      'react/jsx-uses-vars': 'error',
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
      // New in eslint 10's recommended set; the app predates them.
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      'no-constant-binary-expression': 'off',
    },
  },
];
