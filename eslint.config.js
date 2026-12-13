import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

// TS/TSX 检查用 typescript-eslint（v1.3.3 起已安装）。规则以"警告"级别启用，存量问题清理完再逐步改为 error。
// package.json 的 lint 脚本用 --max-warnings 设上限：只能减少不能增加。清掉一批存量后，把上限同步调低。
let tsConfigs = []
try {
  const { default: tseslint } = await import('typescript-eslint')
  const toWarn = (rules = {}) =>
    Object.fromEntries(
      Object.entries(rules).map(([name, value]) => {
        const level = Array.isArray(value) ? value[0] : value
        const off = level === 'off' || level === 0
        return [name, off ? value : Array.isArray(value) ? ['warn', ...value.slice(1)] : 'warn']
      }),
    )
  tsConfigs = [
    ...tseslint.configs.recommended,
    reactHooks.configs.flat.recommended,
  ].map((c) => ({ ...c, files: ['**/*.{ts,tsx}'], rules: toWarn(c.rules) }))
  tsConfigs.push({
    files: ['**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    rules: {
      // 项目已有 ConfirmDialog / PromptDialog，避免原生阻塞式弹窗
      'no-alert': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      // 以下划线开头的参数 / 变量表示有意不用（与 tsconfig 的 noUnusedParameters 约定一致）
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    },
  })
} catch {
  console.warn('[eslint] 未安装 typescript-eslint，已跳过 TS/TSX 检查（npm i -D typescript-eslint 后自动启用）')
}

export default defineConfig([
  // services/* 是独立的服务端包，各自有类型检查与测试（见各自的 package.json）
  globalIgnores(['dist', 'coverage', '.claude', 'services']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    rules: {
      'no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]' }],
    },
  },
  ...tsConfigs,
])
