import js from "@eslint/js";
import globals from "globals";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";

export default [
  { ignores: ["dist/", "data/"] },

  // The React app.
  {
    files: ["src/**/*.{js,jsx}"],
    ...react.configs.flat.recommended,
    ...react.configs.flat["jsx-runtime"],
    languageOptions: {
      ...react.configs.flat.recommended.languageOptions,
      globals: globals.browser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    settings: { react: { version: "detect" } },
    plugins: {
      react,
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...react.configs.flat.recommended.rules,
      ...react.configs.flat["jsx-runtime"].rules,
      ...reactHooks.configs.flat.recommended.rules,
      // React 19 ignores propTypes, and this project never declared them.
      "react/prop-types": "off",
      // The hook that reads the context lives next to its provider.
      "react-refresh/only-export-components": ["warn", { allowExportNames: ["useGlobalContext"] }],
      // `{ node, ...props }` is how react-markdown props are passed on without node.
      "no-unused-vars": ["error", { ignoreRestSiblings: true }],
    },
  },

  // The board server, the MCP server and build config run in Node.
  {
    files: ["server/**/*.js", "mcp/**/*.js", "vite.config.js", "eslint.config.js", "postcss.config.js"],
    languageOptions: { globals: globals.node, ecmaVersion: "latest", sourceType: "module" },
    rules: js.configs.recommended.rules,
  },

  // Tests run in Node, but the callbacks passed to page.evaluate run in the browser.
  {
    files: ["tests/**/*.mjs"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: js.configs.recommended.rules,
  },
];
