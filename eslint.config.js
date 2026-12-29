import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'data/', 'out/', '*.config.*'] },
  ...tseslint.configs.recommended,
  {
    languageOptions: { parserOptions: { projectService: true } },
    // fast-check's assert returns a promise: forgetting to await it hides failures.
    rules: { '@typescript-eslint/no-floating-promises': 'error' },
  },
);
