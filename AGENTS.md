# harness-audit

CLI and library that audits a repository's AI-coding-agent harness: 30 deterministic checks across six
stations, a 0–100 score and an Autonomy Level 0–5. TypeScript, Node >= 20, zero runtime dependencies.
Published under two names from one build, `@wondelai/harness-audit` and `harness-audit`, always at the
same version.

## Commands

The package runs on Node >= 20, but developing it needs Node 22.18+ (or 24+): `oxlint.config.ts` loads only there.

```bash
bun install --frozen-lockfile
bun run verify       # lint + typecheck + tests (the test script builds first): the gate, run it before you finish
bun run lint         # `bun lint`: Bun's linter with @cloudflare/oxlint-config (oxlint.config.ts); `bun run lint:fix` applies the safe fixes only
bun run typecheck    # tsc --noEmit for src/, tsc -p tests for the tests
bun run build        # esbuild bundles into dist/, then tsc emits the .d.ts files
bun run test         # build, then bun test --parallel; the CLI tests run the built dist/cli.js (built once up front, so parallel test files cannot race on it), and the scripts under test run on `node`, not `process.execPath`
```

Try a change on a real repository: `node dist/cli.js /path/to/repo` (add `--verbose`, `--format json`,
`--prompt`, or `init /path --dry-run`).

## Invariants

- **The audit only reads.** `init` and `--out` are the two things that write, and `init` never overwrites
  a file without `--force`.
- **The scan is what git shows a teammate.** `RepoContext` lists tracked files plus untracked files that
  `.gitignore` does not exclude. A finding never comes from an ignored file; `readUnscannedText` exists
  only to resolve references such as a tsconfig preset in `node_modules`.
- **Never print a secret.** Evidence for a credential is `file:line provider`, nothing more.
- **Evidence names what was read; the fix names only what was found.** No fix text that lists problems
  the check did not see in this repository.
- **Every stack by its own conventions.** No check may assume `package.json`. A new stack goes into
  `src/capabilities.ts` (verify commands) and the stack-aware branches of the loop and harness checks.
- **Every user-facing string exists in `en` and `pl`.**
- **Zero runtime dependencies.** Parsing YAML, TOML or JSONC stays hand-rolled and line-based.
- **No lint rule is switched off** (`oxlint.config.ts`, `@cloudflare/oxlint-config`); fix the code. `no-console` is off only in `scripts/`. Two single-line `oxlint-disable-next-line` casts exist, each with its reason: `parseJsonc` in `src/fs-scanner.ts` and `parseJsonAs` in `tests/fixtures.ts`. Untyped input is read through `src/json.ts` (`parseJson`, `isJsonObject`) and `lookup()` in `src/lookup.ts`, not cast.

## Read before you touch

- `src/fs-scanner.ts`: file listing (git or walk), stack detection, the `RepoContext` every check reads.
- `src/capabilities.ts`: the one place that knows what a command proves (test, lint, typecheck, build).
  `src/ci.ts` uses it to read what a pull request is gated on.
- `src/checks/<station>.ts`: one file per station. A check returns status, evidence, why and fix.
- `src/scoring.ts`: level thresholds, gating caps, impact points, priority order. The "Autonomy Ladder"
  table in `README.md` restates the caps, so change both together.
- `src/brief.ts`: what the root AGENTS.md / CLAUDE.md say (routed docs, boundary rules, module map),
  read once for every check that asks.
- `src/i18n.ts`: every user-facing string. `TOOL_VERSION` is read from `package.json`, the one place
  the version lives.
- `tests/accuracy.test.ts`: one test per false finding that was fixed. Tests build real temporary
  repositories with `tests/fixtures.ts`; the scanner is never mocked.

## Release

The version lives in `package.json` only. Releases are **automatic on every push/merge to `main`**
through `.github/workflows/release.yml` (which also accepts manual `v*` tags and `workflow_dispatch`):

1. `scripts/auto-version.mjs` checks npm for both `@wondelai/harness-audit` and `harness-audit`:
   - If the `package.json` version is not yet on npm (for example, bumped in the PR), it releases that exact version.
   - If both packages already have that version on npm and new commits landed since `v<version>`, it computes the next semver version from Conventional Commits (`feat:` → minor, `fix:`/`chore:` → patch), updates `package.json`, commits `chore(release): vX.Y.Z`, and pushes both commit and tag `vX.Y.Z` to `main`.
2. After resolving the version, the workflow runs `bun run verify` (baking `TOOL_VERSION` into `dist/cli.js`), publishes the build under both names with `scripts/publish.mjs` (npm OIDC trusted publishing, no token), waits until `npx harness-audit@X --version` and `npx @wondelai/harness-audit@X --version` both print `X`, and creates the GitHub release.
3. Add `[skip release]` to a commit subject only when a `main` change should not publish a new npm version. `bun run release:dry-run` previews what would be uploaded without uploading.
