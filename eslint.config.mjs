// @ts-check
import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier/flat";
import nextVitals from "eslint-config-next/core-web-vitals";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "**/node_modules/**",
    "**/.next/**",
    "**/out/**",
    "**/.wrangler/**",
    "**/next-env.d.ts",
    "eval/**",
    ".claude/**",
    "**/.venv/**",
    // Downloaded copies of the shared stylesheet and script, kept byte for byte.
    "apps/web/public/ink/**",
  ]),

  // Domain package and Worker: TypeScript, no framework.
  {
    files: ["packages/**/*.ts", "apps/api/**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    rules: {
      // Only ask for const when every name in a destructure can be const.
      "prefer-const": ["error", { destructuring: "all" }],
      // `const { dropped, ...kept } = obj` is how contract fields are stripped.
      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }],
    },
  },

  // Dashboard: Next.js rules (React, hooks, Core Web Vitals).
  {
    files: ["apps/web/**/*.{js,jsx,mjs,ts,tsx}"],
    extends: [nextVitals],
    settings: { next: { rootDir: "apps/web/" } },
  },
  // Dashboard TypeScript: the same typescript-eslint rules as the API (no-explicit-any et al.).
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    extends: [tseslint.configs.recommended],
  },

  // Node scripts and config files.
  {
    files: ["**/*.mjs", "apps/web/scripts/**"],
    languageOptions: { globals: globals.node },
  },

  // Formatting belongs to Prettier; turn off rules that would fight it. Keep last.
  eslintConfigPrettier,
]);
