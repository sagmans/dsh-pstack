/**
 * Lockfile-backed upstream pstack asset catalogue and skill file reader.
 *
 * Reads the locked skill list from `upstream.lock.json` so the runtime provider
 * exposes strictly the vetted, SHA-256-tracked upstream skills under
 * `upstream/skills/` without mutating upstream text or scanning untracked files.
 *
 * @module catalog
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSkillName } from '@deepseek-ai/dsh-skill';
import { type ParsedSkillDocument, parseSkillMarkdown } from './frontmatter.js';
import { assertSafeAbsolutePath, isNotFoundFsError, isPlainRecord } from './guards.js';

/** Directory names inside the package root holding immutable upstream and adapter assets. */
const UPSTREAM_DIRNAME = 'upstream';
const ADAPTER_DIRNAME = 'adapter';
const SKILLS_SUBDIR = 'skills';
const AGENTS_SUBDIR = 'agents';
const DOCS_GUIDE_SUBDIR = 'docs/guide';
const SKILL_FILENAME = 'SKILL.md';
const LOCK_FILENAME = 'upstream.lock.json';

/** Pattern extracting locked skill entry names from `upstream.lock.json` keys. */
const LOCKED_SKILL_ENTRY_PATTERN = /^skills\/([^/]+)\/SKILL\.md$/;

/** Resolved absolute roots for one packaged or overridden dsh-pstack asset tree. */
export interface PackageAssetLayout {
  readonly packageRoot: string;
  readonly upstreamRoot: string;
  readonly skillsRoot: string;
  readonly agentsRoot: string;
  readonly docsGuideRoot: string;
  readonly adapterRoot: string;
  readonly lockFilePath: string;
}

/** Locator identifying one bundled upstream skill directory and `SKILL.md` file. */
export interface BundledSkillEntry {
  readonly skillName: string;
  readonly skillDir: string;
  readonly skillFile: string;
}

/** Discriminated outcome of reading and parsing one upstream `SKILL.md`. */
export type SkillReadResult =
  | {
      readonly kind: 'loaded';
      readonly entry: BundledSkillEntry;
      readonly document: ParsedSkillDocument;
    }
  | {
      readonly kind: 'failed';
      readonly entry: BundledSkillEntry;
      readonly error: unknown;
      readonly persistent: boolean;
    };

/** Checks that a resolved child path stays strictly inside its expected parent root. */
function isContainedPath(parentRoot: string, candidatePath: string): boolean {
  const rel = relative(parentRoot, candidatePath);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Resolves the package asset layout from an explicit `assetRoot` or the
 * installed package root next to `dist/`.
 */
export function resolvePackageAssetLayout(assetRoot?: string): PackageAssetLayout {
  const rawRoot = assetRoot ?? fileURLToPath(new URL('..', import.meta.url));
  const safeRoot = assertSafeAbsolutePath(rawRoot, 'assetRoot');
  const normalizedRoot = resolve(safeRoot);
  const upstreamRoot = join(normalizedRoot, UPSTREAM_DIRNAME);
  return {
    packageRoot: normalizedRoot,
    upstreamRoot,
    skillsRoot: join(upstreamRoot, SKILLS_SUBDIR),
    agentsRoot: join(upstreamRoot, AGENTS_SUBDIR),
    docsGuideRoot: join(upstreamRoot, DOCS_GUIDE_SUBDIR),
    adapterRoot: join(normalizedRoot, ADAPTER_DIRNAME),
    lockFilePath: join(normalizedRoot, LOCK_FILENAME),
  };
}

/** Builds one path-contained skill entry for a validated kebab-case skill name. */
export function buildSkillEntry(layout: PackageAssetLayout, skillName: string): BundledSkillEntry {
  if (!isSkillName(skillName)) {
    throw new Error(`dsh-pstack: invalid skill name "${skillName}"`);
  }
  const skillDir = resolve(layout.skillsRoot, skillName);
  const skillFile = resolve(skillDir, SKILL_FILENAME);
  if (!isContainedPath(layout.skillsRoot, skillDir) || !isContainedPath(skillDir, skillFile)) {
    throw new Error(`dsh-pstack: skill path escapes upstream skills root for "${skillName}"`);
  }
  return { skillName, skillDir, skillFile };
}

/**
 * Validates an opaque `SkillCandidate.locator` returned by `ctx.skills.get()`
 * in O(1), confirming exact path equality against `layout.skillsRoot`.
 */
export function resolveBundledLocator(
  locator: unknown,
  expectedSkillName: string,
  layout: PackageAssetLayout,
): BundledSkillEntry | undefined {
  if (!isPlainRecord(locator) || locator.skillName !== expectedSkillName) {
    return undefined;
  }
  if (!isSkillName(expectedSkillName)) {
    return undefined;
  }
  const expected = buildSkillEntry(layout, expectedSkillName);
  if (locator.skillDir !== expected.skillDir || locator.skillFile !== expected.skillFile) {
    return undefined;
  }
  return expected;
}

/**
 * Reads `upstream.lock.json` and returns the deterministic sorted list of
 * locked upstream skill entries contained strictly within `upstream/skills/`.
 */
export async function loadLockedSkillEntries(
  layout: PackageAssetLayout,
  signal?: AbortSignal,
): Promise<readonly BundledSkillEntry[]> {
  const raw = await readFile(layout.lockFilePath, { encoding: 'utf8', signal });
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.files)) {
    throw new Error(`dsh-pstack: ${layout.lockFilePath} must contain a JSON object with "files"`);
  }
  const skillNames: string[] = [];
  for (const relPath of Object.keys(parsed.files)) {
    const match = LOCKED_SKILL_ENTRY_PATTERN.exec(relPath);
    if (match?.[1] !== undefined) {
      skillNames.push(match[1]);
    }
  }
  skillNames.sort();
  return skillNames.map((skillName) => buildSkillEntry(layout, skillName));
}

/**
 * Reads and parses one locked upstream `SKILL.md` file without modifying it.
 *
 * Missing files and malformed frontmatter are classified as persistent failures
 * so discovery can report a complete catalog of healthy skills, whereas
 * transient filesystem errors remain non-persistent so DSH retries discovery.
 */
export async function readBundledSkill(
  entry: BundledSkillEntry,
  signal?: AbortSignal,
): Promise<SkillReadResult> {
  let raw: string;
  try {
    raw = await readFile(entry.skillFile, { encoding: 'utf8', signal });
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return { kind: 'failed', entry, error, persistent: isNotFoundFsError(error) };
  }
  try {
    const document = parseSkillMarkdown(raw, entry.skillFile);
    if (document.name !== entry.skillName) {
      throw new Error(
        `dsh-pstack: skill name "${document.name}" does not match directory "${entry.skillName}"`,
      );
    }
    return { kind: 'loaded', entry, document };
  } catch (error) {
    return { kind: 'failed', entry, error, persistent: true };
  }
}
