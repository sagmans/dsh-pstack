#!/usr/bin/env node
/**
 * Upstream integrity, relative-link, and differential YAML parser verifier.
 *
 * Proves that `upstream/` is a clean, immutable 1:1 mirror of the pinned
 * `cursor/plugins/pstack` commit recorded in `upstream.lock.json` (no extra,
 * missing, modified, symlinked, binary, or executable script files), that
 * upstream MIT attribution and adapter files are intact, that relative links
 * resolve within the locked tree, and that every bundled `SKILL.md` parses
 * identically under both our zero-dep parser and DSH's shipped
 * `@deepseek-ai/dsh-skill-filesystem` YAML parser.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import * as skillFilesystemPlugin from '@deepseek-ai/dsh-skill-filesystem';
import { parseSkillMarkdown } from '../dist/frontmatter.js';
import { toPosixPath } from '../dist/guards.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const UPSTREAM_ROOT = join(ROOT, 'upstream');
const ADAPTER_ROOT = join(ROOT, 'adapter');
const LOCK_PATH = join(ROOT, 'upstream.lock.json');

const SHA1_HEX_PATTERN = /^[0-9a-f]{40}$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const LOCKED_SKILL_PATH = /^skills\/([^/]+)\/SKILL\.md$/u;
const ALLOWED_UPSTREAM_EXTENSIONS = new Set(['.md', '.tsv']);
const ALLOWED_EXTENSIONLESS_FILES = new Set(['LICENSE']);
const FORBIDDEN_UPSTREAM_DIRS = new Set(['scripts', 'images', 'automations', 'harness', '.git']);
const REQUIRED_ADAPTER_FILES = ['dsh-mapping.md', 'setup-pstack.md'];
const EXPECTED_MODEL_INVOCABLE_SKILLS = new Set(['setup-pstack']);
const EXCLUDED_UPSTREAM_LINK_TARGETS = new Set(['docs/harness/claude-code.md']);
const EXTERNAL_OR_ANCHOR_LINK = /^(?:https?:|mailto:|#|\/)/iu;

/** Parses `upstream.lock.json` fail-closed without throwing on malformed JSON. */
function readLockJson(problems) {
  if (!existsSync(LOCK_PATH)) {
    problems.push('upstream.lock.json is missing');
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      problems.push('upstream.lock.json root must be a JSON object');
      return undefined;
    }
    return parsed;
  } catch (error) {
    problems.push(
      `upstream.lock.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** Validates top-level `upstream.lock.json` metadata before inspecting files. */
function readAndValidateLockfile(problems) {
  const lock = readLockJson(problems);
  if (lock === undefined) return undefined;
  const exactFields = [
    ['repository', 'https://github.com/cursor/plugins'],
    ['directory', 'pstack'],
    ['license', 'MIT'],
    ['algorithm', 'sha256'],
  ];
  for (const [key, expected] of exactFields) {
    if (lock[key] !== expected) {
      problems.push(`upstream.lock.json ${key} must be ${expected}, got ${String(lock[key])}`);
    }
  }
  if (typeof lock.commit !== 'string' || !SHA1_HEX_PATTERN.test(lock.commit)) {
    problems.push(`upstream.lock.json commit must be a 40-char SHA, got ${String(lock.commit)}`);
  }
  if (typeof lock.version !== 'string' || lock.version.trim().length === 0) {
    problems.push('upstream.lock.json version must be a non-empty string');
  }
  if (typeof lock.files !== 'object' || lock.files === null || Array.isArray(lock.files)) {
    problems.push('upstream.lock.json files must be an object');
    return undefined;
  }
  return lock;
}

/** Recursively walks `upstream/`, flagging symlinks, forbidden directories, and disallowed files. */
function walkUpstream(dir, problems, found) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = toPosixPath(relative(UPSTREAM_ROOT, full));
    const lstat = lstatSync(full);
    if (lstat.isSymbolicLink()) {
      problems.push(`symlink forbidden in upstream/: ${rel}`);
      continue;
    }
    if (entry.name.startsWith('.')) {
      problems.push(`hidden entry forbidden in upstream/: ${rel}`);
      continue;
    }
    if (entry.isDirectory()) {
      if (FORBIDDEN_UPSTREAM_DIRS.has(entry.name)) {
        problems.push(`excluded directory present in upstream/: ${rel}`);
        continue;
      }
      walkUpstream(full, problems, found);
      continue;
    }
    if (!lstat.isFile()) {
      problems.push(`non-regular file forbidden in upstream/: ${rel}`);
      continue;
    }
    const ext = extname(entry.name).toLowerCase();
    if (!ALLOWED_UPSTREAM_EXTENSIONS.has(ext) && !ALLOWED_EXTENSIONLESS_FILES.has(rel)) {
      problems.push(`disallowed upstream file extension: ${rel}`);
      continue;
    }
    found.push(rel);
  }
}

/**
 * Verifies exact 1:1 file inventory and SHA-256 hashes while caching each
 * verified file's UTF-8 contents from a single disk read.
 */
function checkInventoryAndHashes(lock, lockedPaths, actualFiles, problems) {
  const actualSet = new Set(actualFiles);
  const lockedSet = new Set(lockedPaths);
  const textCache = new Map();

  for (const rel of lockedPaths) {
    const expectedHash = lock.files[rel];
    if (typeof expectedHash !== 'string' || !SHA256_HEX_PATTERN.test(expectedHash)) {
      problems.push(`invalid sha256 entry in upstream.lock.json for ${rel}`);
      continue;
    }
    if (!actualSet.has(rel)) {
      problems.push(`locked upstream file missing on disk: ${rel}`);
      continue;
    }
    const rawBuffer = readFileSync(join(UPSTREAM_ROOT, rel));
    const actualHash = createHash('sha256').update(rawBuffer).digest('hex');
    if (actualHash !== expectedHash) {
      problems.push(
        `hash mismatch for upstream/${rel}: expected ${expectedHash}, got ${actualHash}`,
      );
    }
    textCache.set(rel, rawBuffer.toString('utf8'));
  }
  for (const rel of actualFiles) {
    if (!lockedSet.has(rel)) {
      problems.push(`untracked file in upstream/ missing from upstream.lock.json: ${rel}`);
    }
  }
  return textCache;
}

/** Verifies legal license preservation and adapter file presence. */
function checkAttributionAndAdapters(textCache, problems) {
  const licenseText = textCache.get('LICENSE');
  if (licenseText === undefined) {
    problems.push('upstream/LICENSE is missing');
  } else if (!licenseText.includes('MIT License') || !licenseText.includes('Lauren Tan')) {
    problems.push('upstream/LICENSE is missing expected MIT License / Lauren Tan notice');
  }
  for (const adapterFile of REQUIRED_ADAPTER_FILES) {
    const fullPath = join(ADAPTER_ROOT, adapterFile);
    if (!existsSync(fullPath) || readFileSync(fullPath, 'utf8').trim().length === 0) {
      problems.push(`adapter/${adapterFile} is missing or empty`);
    }
  }
}

/** Checks relative Markdown links in one upstream skill doc against locked files and directories. */
function checkRelativeLinks(rel, text, lockedSet, lockedDirs, problems) {
  const fullPath = join(UPSTREAM_ROOT, rel);
  for (const match of text.matchAll(/\]\(([^)\s]+)\)/gu)) {
    const rawTarget = (match[1] ?? '').split('#')[0] ?? '';
    if (rawTarget.length === 0 || EXTERNAL_OR_ANCHOR_LINK.test(rawTarget)) continue;
    const targetRel = toPosixPath(relative(UPSTREAM_ROOT, resolve(dirname(fullPath), rawTarget)));
    if (
      !lockedSet.has(targetRel) &&
      !lockedDirs.has(targetRel) &&
      !EXCLUDED_UPSTREAM_LINK_TARGETS.has(targetRel)
    ) {
      problems.push(`broken relative link in upstream/${rel} -> ${targetRel}`);
    }
  }
}

/** Parses every locked `SKILL.md` once and verifies relative links across skill docs. */
function checkSkillsAndRelativeLinks(lockedPaths, textCache, problems) {
  const lockedSet = new Set(lockedPaths);
  const lockedDirs = new Set(lockedPaths.map((rel) => toPosixPath(dirname(rel))));
  const parsedSkills = new Map();

  for (const rel of lockedPaths) {
    const text = textCache.get(rel);
    if (text === undefined) continue;

    const skillMatch = LOCKED_SKILL_PATH.exec(rel);
    if (skillMatch !== null) {
      const dirName = skillMatch[1];
      const fullPath = join(UPSTREAM_ROOT, rel);
      try {
        const parsed = parseSkillMarkdown(text, fullPath);
        if (parsed.name !== dirName) {
          problems.push(
            `skill name mismatch in ${rel}: frontmatter "${parsed.name}" !== dir "${dirName}"`,
          );
        }
        const expectModel = EXPECTED_MODEL_INVOCABLE_SKILLS.has(dirName);
        if (parsed.invocation.modelInvocable !== expectModel) {
          problems.push(
            `unexpected modelInvocable=${String(parsed.invocation.modelInvocable)} for ${dirName}`,
          );
        }
        if (!parsed.invocation.userInvocable) {
          problems.push(`expected userInvocable=true for ${dirName}`);
        }
        parsedSkills.set(dirName, parsed);
      } catch (error) {
        problems.push(`frontmatter parse failed for ${rel}: ${String(error)}`);
      }
    }

    if (rel.startsWith('skills/') && rel.endsWith('.md')) {
      checkRelativeLinks(rel, text, lockedSet, lockedDirs, problems);
    }
  }

  if (parsedSkills.size === 0) {
    problems.push('no locked skills found under upstream/skills/');
  }
  return parsedSkills;
}

/**
 * Differential parity check against `@deepseek-ai/dsh-skill-filesystem` (which
 * uses DSH's `yaml` parser) to guarantee our zero-dep frontmatter parser stays
 * 100% aligned with DSH across every bundled skill.
 */
async function checkDshYamlParserParity(parsedSkills, problems) {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-pstack-parity-'));
  const ctx = new Context();
  try {
    await ctx.plugin(SkillRegistry);
    await ctx.plugin(skillFilesystemPlugin, {
      includeDefaultRoots: false,
      dshHome: join(scratch, 'dsh'),
      agentsHome: join(scratch, 'agents'),
      bundledSkillDir: join(UPSTREAM_ROOT, 'skills'),
      watch: false,
    });
    const dshSkills = await ctx.skills.list({ cwd: scratch });
    const byName = new Map(dshSkills.map((skill) => [skill.name, skill]));

    if (byName.size !== parsedSkills.size) {
      problems.push(
        `DSH yaml parser discovered ${byName.size} skills, expected ${parsedSkills.size}`,
      );
    }
    for (const [skillName, ours] of parsedSkills) {
      const theirs = byName.get(skillName);
      if (theirs === undefined) {
        problems.push(`DSH yaml parser failed to discover skill "${skillName}"`);
        continue;
      }
      if (theirs.description !== ours.description) {
        problems.push(`description mismatch vs DSH yaml parser for "${skillName}"`);
      }
      if (theirs.whenToUse !== ours.whenToUse) {
        problems.push(`whenToUse mismatch vs DSH yaml parser for "${skillName}"`);
      }
      if (
        theirs.invocation.modelInvocable !== ours.invocation.modelInvocable ||
        theirs.invocation.userInvocable !== ours.invocation.userInvocable
      ) {
        problems.push(`invocation policy mismatch vs DSH yaml parser for "${skillName}"`);
      }
    }
  } finally {
    await ctx.fiber.dispose();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Entrypoint running all upstream integrity and parity checks fail-closed. */
async function main() {
  const problems = [];
  const lock = readAndValidateLockfile(problems);
  if (lock !== undefined) {
    if (!existsSync(UPSTREAM_ROOT)) {
      problems.push('upstream/ directory is missing');
    } else {
      const actualFiles = [];
      walkUpstream(UPSTREAM_ROOT, problems, actualFiles);
      actualFiles.sort();
      const lockedPaths = Object.keys(lock.files).sort();
      const textCache = checkInventoryAndHashes(lock, lockedPaths, actualFiles, problems);
      checkAttributionAndAdapters(textCache, problems);
      const parsedSkills = checkSkillsAndRelativeLinks(lockedPaths, textCache, problems);
      await checkDshYamlParserParity(parsedSkills, problems);
      if (problems.length === 0) {
        console.log(
          `integrity: ok (${actualFiles.length} upstream files, ${parsedSkills.size} skills, DSH yaml parity verified, v${lock.version} @ ${lock.commit.slice(0, 12)})`,
        );
        return;
      }
    }
  }
  console.error('integrity: failed');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

await main();
