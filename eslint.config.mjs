import tseslint from "typescript-eslint";

/**
 * ESLint 9 flat config. Deliberately correctness-focused: this codebase is
 * large and untyped in places, so style rules that would produce thousands of
 * findings are not enabled here. `npm run lint` must fail on real defects.
 */
export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "desktop/**",
      "target/**",
      "sandbox-test/**",
      "harness/**",
      "**/*.d.ts",
      // Build and diagnostic helpers are scripts, not shipped code.
      "scripts/**/*.mjs",
    ],
  },
  {
    files: ["bin/**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      // Types are checked by `tsc --noEmit`; these rules stay off so lint and
      // typecheck do not duplicate each other's noise.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/no-namespace": "off",
      "@typescript-eslint/no-unsafe-function-type": "off",
      "@typescript-eslint/no-this-alias": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrors: "none",
          ignoreRestSiblings: true,
        },
      ],
      "no-case-declarations": "off",
      "no-useless-escape": "off",
      "no-control-regex": "off",
      "prefer-const": "off",
      eqeqeq: ["error", "smart"],
      "no-self-compare": "error",
      "no-unreachable": "error",
      "no-dupe-else-if": "error",
      "no-constant-binary-expression": "error",
      "no-var": "error",
    },
  }
);
