import tseslint from 'typescript-eslint'

export default [
  { ignores: ['dist/**', 'src/api-schema.d.ts'] },
  ...tseslint.configs.recommended,
]
