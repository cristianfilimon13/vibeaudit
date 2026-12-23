import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import jsxA11y from "eslint-plugin-jsx-a11y";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}"],
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@octokit/auth-app",
              message:
                "Import @octokit/auth-app only from server-side library modules such as src/lib/github/app-client.ts.",
            },
          ],
        },
      ],
    },
  },
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "node_modules/**",
    "coverage/**",
    "test-results/**",
    "src/generated/**",
    // The default clone base (CLONE_BASE_DIR): copies of other repos, and of this one.
    "repos/**",
    // Git worktrees of this repo. Each one runs its own check from its own root.
    "worktrees/**",
  ]),
]);

export default eslintConfig;
