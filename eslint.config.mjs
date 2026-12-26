/**
 * E-11：最小规则集 ESLint flat config（非类型感知 parser，保证 check 速度）。
 *
 * - react-hooks/rules-of-hooks：error（阻断条件 / 回调内调用 Hook）；
 * - react-hooks/exhaustive-deps：error（阻断依赖漏写；确属有意的省略必须写明理由）；
 * - no-unused-vars / no-explicit-any 不强制存量（存量 any 由 check-any-budget.mjs 防增长）。
 */
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      'web/**',
      'release/**',
      '**/*.d.ts',
    ],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
    files: ['src/**/*.{ts,tsx}', 'server/src/**/*.ts', 'shell/src/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'no-new-func': 'off',
    },
  },
]
