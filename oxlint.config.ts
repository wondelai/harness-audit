import cloudflarePreset from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

// Bun 1.5.0 rejects the preset's option for this rule and then lints nothing: https://github.com/oven-sh/bun/issues/50852
const cloudflare = {
  ...cloudflarePreset,
  rules: { ...cloudflarePreset.rules, '@typescript-eslint/await-thenable': 'error' as const },
};

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  overrides: [
    {
      // Release tooling run from a terminal or CI: console is how it reports progress.
      // src/ keeps the rule, the CLI there writes through its own output helpers.
      files: ['scripts/**'],
      rules: { 'no-console': 'off' },
    },
  ],
});
