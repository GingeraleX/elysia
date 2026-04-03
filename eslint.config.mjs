import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

/**
 * Flat ESLint config for the backend.
 *
 * Replaces the legacy `.eslintrc.cjs`: ESLint 10 only reads flat config, and
 * the CJS `extends: ["prettier"]` chain has no flat equivalent. The rule set is
 * the same one the backend already enforced — `eslint:recommended`,
 * typescript-eslint recommended, the four project rules below, and
 * `eslint-config-prettier` last so formatting is never a lint concern.
 *
 * `projectService` replaces `parserOptions.project`: it resolves the nearest
 * tsconfig per file, which is what makes the two type-aware rules
 * (`no-floating-promises`, `no-misused-promises`) run over `src/` and `tests/`
 * without a hand-maintained file list.
 */
export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "coverage/", "mcp-server/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // TypeScript already resolves every identifier; `no-undef` only reports
      // Node/global names it does not model (`process`, `console`, `Bun`).
      "no-undef": "off",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
      "no-console": ["error", { allow: ["warn", "error"] }],
    },
  },
  prettier,
);
