#!/usr/bin/env node
// Resolves or bumps package.json version for automatic releases on `main`.
//
// Modes:
//   node scripts/auto-version.mjs --write [--github-output <file>]
//     If either `@wondelai/harness-audit` or `harness-audit` does not yet have
//     package.json's current version on npm, releases that version without
//     creating an extra bump commit (honors manual version bumps in PRs).
//     Otherwise computes the next semver version from Conventional Commits
//     since tag `v<currentVersion>`, updates package.json & package-lock.json
//     with `npm version <next> --no-git-tag-version`, and outputs release vars.
//   node scripts/auto-version.mjs --compute <currentVersion> --messages <jsonArray>
//     Prints the computed next semver version to stdout (used by tests).
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const NAMES = ['@wondelai/harness-audit', 'harness-audit'];
const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * Pure semver bump calculator driven by Conventional Commits messages.
 * @param {string} currentVersion
 * @param {ReadonlyArray<string>} commitMessages
 * @returns {string}
 */
export function computeNextVersion(currentVersion, commitMessages) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(currentVersion.trim());
  if (!match) {
    throw new Error(`Invalid semver version: "${currentVersion}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (commitMessages.length === 0) {
    return currentVersion;
  }

  let hasBreaking = false;
  let hasMinor = false;

  for (const rawMsg of commitMessages) {
    const msg = rawMsg.trim();
    if (!msg) {
      continue;
    }
    if (/BREAKING CHANGE:/m.test(msg) || /^[a-z]+(?:\([^)]+\))?!:/m.test(msg)) {
      hasBreaking = true;
      break;
    }
    if (/^feat(?:\([^)]+\))?:/m.test(msg) || /\[minor\]/i.test(msg)) {
      hasMinor = true;
    }
  }

  if (hasBreaking) {
    return major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
  }
  if (hasMinor) {
    return `${major}.${minor + 1}.0`;
  }
  return `${major}.${minor}.${patch + 1}`;
}

function capture(cmd, args, cwd = root) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function isOnNpm(name, version) {
  return capture('npm', ['view', `${name}@${version}`, 'version']) === version;
}

function writeOutputs(outputPath, values) {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  for (const line of lines) {
    console.log(line);
  }
  if (outputPath) {
    appendFileSync(outputPath, `${lines.join('\n')}\n`);
  }
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : '';
}

function main() {
  const computeVer = getArgValue('--compute');
  if (computeVer) {
    const rawMsgs = getArgValue('--messages') || '[]';
    const parsed = JSON.parse(rawMsgs);
    if (!Array.isArray(parsed)) {
      throw new Error('--messages must be a JSON array of strings');
    }
    const msgs = parsed.filter((item) => typeof item === 'string');
    process.stdout.write(`${computeNextVersion(computeVer, msgs)}\n`);
    return;
  }

  const shouldWrite = process.argv.includes('--write');
  const outputPath = getArgValue('--github-output');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const currentVersion = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  if (!currentVersion) {
    throw new Error('package.json is missing a valid string version');
  }

  const headSubject = capture('git', ['log', '-1', '--pretty=%s']);
  if (headSubject.startsWith('chore(release): v') || /\[skip release\]/i.test(headSubject)) {
    writeOutputs(outputPath, {
      should_release: 'false',
      version: currentVersion,
      bumped: 'false',
    });
    return;
  }

  const allPublished = NAMES.every((name) => isOnNpm(name, currentVersion));
  if (!allPublished) {
    writeOutputs(outputPath, {
      should_release: 'true',
      version: currentVersion,
      bumped: 'false',
    });
    return;
  }

  const currentTag = `v${currentVersion}`;
  const hasTag = capture('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${currentTag}`]) !== '';
  const range = hasTag ? `${currentTag}..HEAD` : '-n 1 HEAD';
  const rawLog = hasTag
    ? capture('git', ['log', range, '--pretty=%B%x1e'])
    : capture('git', ['log', '-1', '--pretty=%B%x1e']);
  const commits = rawLog
    .split('\u001e')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (hasTag && commits.length === 0) {
    writeOutputs(outputPath, {
      should_release: 'false',
      version: currentVersion,
      bumped: 'false',
    });
    return;
  }

  const nextVersion = computeNextVersion(currentVersion, commits);
  if (shouldWrite) {
    execFileSync('npm', ['version', nextVersion, '--no-git-tag-version'], {
      cwd: root,
      stdio: 'inherit',
    });
  }

  writeOutputs(outputPath, {
    should_release: 'true',
    version: nextVersion,
    bumped: 'true',
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
