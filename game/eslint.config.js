// @ts-check
// ESLint flat config for the BeatPilot web game.
//
// The game compiles with TypeScript 7 (native Go compiler), which no longer ships the JS
// compiler API that typescript-eslint needs. We therefore install TypeScript 6 under the alias
// `typescript-for-lint` and redirect `require('typescript')` to it *only* for typescript-eslint's
// own packages. `tsc` / Vite keep using TypeScript 7.
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tsForLint = require.resolve('typescript-for-lint');
const LINT_PKGS = /[\\/]node_modules[\\/](@typescript-eslint|typescript-eslint|ts-api-utils)[\\/]/;
// @ts-expect-error -- internal Node API
const origResolve = Module._resolveFilename;
// @ts-expect-error -- internal Node API
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === 'typescript' && parent?.filename && LINT_PKGS.test(parent.filename)) {
    return tsForLint;
  }
  return origResolve.call(this, request, parent, ...rest);
};

const { default: js } = await import('@eslint/js');
const { default: tseslint } = await import('typescript-eslint');
const { default: globals } = await import('globals');

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'public/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/consistent-type-imports': ['warn', { fixStyle: 'inline-type-imports' }],
      'no-console': ['warn', { allow: ['warn', 'error', 'info'] }],
      eqeqeq: ['error', 'smart'],
      'prefer-const': 'error',
    },
  },
  {
    files: ['**/*.test.ts'],
    languageOptions: { globals: { ...globals.node, ...globals.vitest } },
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      'no-console': 'off',
    },
  },
  {
    files: ['*.config.{js,ts}', 'scripts/**/*.{js,mjs,ts}'],
    languageOptions: { globals: { ...globals.node } },
  },
);
