#!/usr/bin/env node
/**
 * Public-repository privacy, secret-path, and attribution scanner.
 *
 * Inspects tracked repository files via `git ls-files -z` (falling back to a
 * tree walk only when `.git` is absent) and fails closed if any private path,
 * personal email, forbidden sensitive/local file, symlink, or attribution
 * marker is tracked or present.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const UNTRACKED_WALK_SKIPS = new Set(['.git', 'node_modules', '.local', 'dist']);
const SKIPPED_CONTENT_FILES = new Set(['pnpm-lock.yaml']);
const FORBIDDEN_TRACKED_PREFIXES = ['.local/', 'dist/', 'node_modules/'];
const FORBIDDEN_TRACKED_PATHS = new Set([
  '.githooks/commit-msg.d/90-owner-dco',
  '.githooks/pre-push.d/90-owner-dco',
]);
const FORBIDDEN_FILENAMES = [
  /^\.env(?:\..+)?$/u,
  /\.(?:pem|key|p12|pfx)$/u,
  /^id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/u,
];

/** Patterns constructed dynamically so this file itself is scanned without false self-hits. */
const LINEAR_HOST_PATTERN = new RegExp(['linear', '\\.app'].join(''), 'iu');
const CO_AUTHOR_PATTERN = new RegExp(['co-authored', '-by:'].join(''), 'iu');
const GENERATED_BY_PATTERN = new RegExp(['\\bgenerated ', '(?:by|with)\\b'].join(''), 'iu');

/** Patterns disallowed across every scanned repository file. */
const GLOBAL_FORBIDDEN_PATTERNS = [
  {
    name: 'private macOS home path',
    pattern: /\/Users\/(?!you(?:\/|\b))[A-Za-z0-9._-]+/u,
  },
  {
    name: 'private Linux home path',
    pattern: /\/home\/(?!you(?:\/|\b)|user(?:\/|\b))[A-Za-z0-9._-]+/u,
  },
  {
    name: 'private Windows home path',
    pattern: /[A-Za-z]:\\Users\\(?!you(?:\\|\b)|user(?:\\|\b))[A-Za-z0-9._-]+/u,
  },
  {
    name: 'private issue tracker URL',
    pattern: LINEAR_HOST_PATTERN,
  },
  {
    name: 'personal email address',
    pattern: /[A-Za-z0-9._%+-]+@(?:gmail|yahoo|hotmail|outlook|icloud|protonmail)\.com/iu,
  },
];

/** Attribution patterns disallowed in all repository-owned files outside immutable `upstream/`. */
const OWNED_FORBIDDEN_PATTERNS = [
  {
    name: 'co-author attribution',
    pattern: CO_AUTHOR_PATTERN,
  },
  {
    name: 'generated attribution',
    pattern: GENERATED_BY_PATTERN,
  },
];

/** Combined rule set evaluated once for all repository-owned files. */
const ALL_OWNED_RULES = [...GLOBAL_FORBIDDEN_PATTERNS, ...OWNED_FORBIDDEN_PATTERNS];

/** Normalizes OS path separators to POSIX slashes. */
function toPosix(filePath) {
  return filePath.split(sep).join('/');
}

/** Lists tracked repository paths via `git ls-files -z`, failing closed on git errors. */
function listTrackedPaths() {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return out.split('\0').filter((entry) => entry.length > 0);
}

/** Fallback filesystem walk used only when running outside a Git worktree. */
function walkTreePaths(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (UNTRACKED_WALK_SKIPS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    const rel = toPosix(relative(ROOT, full));
    if (FORBIDDEN_TRACKED_PATHS.has(rel)) continue;
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      walkTreePaths(full, out);
    } else {
      out.push(rel);
    }
  }
}

/** Validates path-level prohibitions (local/build dirs, owner-local hooks, secret filenames, symlinks). */
function collectScannableFiles(problems) {
  const hasGit = existsSync(join(ROOT, '.git'));
  const paths = hasGit ? listTrackedPaths() : [];
  if (!hasGit) {
    walkTreePaths(ROOT, paths);
  }
  const files = [];
  for (const rel of paths) {
    if (FORBIDDEN_TRACKED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      problems.push(`forbidden tracked path prefix: ${rel}`);
      continue;
    }
    if (FORBIDDEN_TRACKED_PATHS.has(rel)) {
      problems.push(`owner-local untracked hook must never be tracked: ${rel}`);
      continue;
    }
    const baseName = rel.slice(rel.lastIndexOf('/') + 1);
    for (const filenameRule of FORBIDDEN_FILENAMES) {
      if (filenameRule.test(baseName)) {
        problems.push(`forbidden sensitive file in tree: ${rel}`);
      }
    }
    const full = join(ROOT, rel);
    let info;
    try {
      info = lstatSync(full);
    } catch {
      problems.push(`tracked file missing on disk: ${rel}`);
      continue;
    }
    if (info.isSymbolicLink()) {
      problems.push(`symlink forbidden in repository: ${rel}`);
      continue;
    }
    if (!info.isFile() || SKIPPED_CONTENT_FILES.has(rel)) continue;
    files.push({ rel, full });
  }
  return files;
}

/** Checks one text file against applicable privacy and attribution rules. */
function scanFile(rel, full, problems) {
  // Shared hook template files live under .githooks/ and belong to the template repo.
  if (rel.startsWith('.githooks/lib/') || rel === '.githooks/GIT_CONVENTION.md') return;

  const content = readFileSync(full, 'utf8');
  const lines = content.split(/\r?\n/u);
  const rules = rel.startsWith('upstream/') ? GLOBAL_FORBIDDEN_PATTERNS : ALL_OWNED_RULES;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const rule of rules) {
      if (rule.pattern.test(line)) {
        problems.push(`${rel}:${index + 1}: matched forbidden ${rule.name}`);
      }
    }
  }
}

/** Runs the privacy scan across tracked files and fails closed on any match. */
function main() {
  const problems = [];
  const files = collectScannableFiles(problems);
  for (const { rel, full } of files) {
    scanFile(rel, full, problems);
  }
  if (problems.length > 0) {
    console.error('privacy: failed');
    for (const problem of problems) {
      console.error(`  - ${problem}`);
    }
    process.exit(1);
  }
  console.log(`privacy: ok (${files.length} files scanned, 0 findings)`);
}

main();
