#!/usr/bin/env node
/**
 * Harness compatibility matrix guard.
 *
 * Ensures bounded semver range compatibility across `dsh.compatibility.dsh`,
 * `engines.dsh`, `peerDependencies`, `devDependencies`, and verified
 * `dsh.compatibility.dshReleases`, and enforces zero runtime `dependencies`:
 * - Rejects single-version runtime pins and alpha targets.
 * - Requires `-0` exclusive upper ceilings (e.g. `<0.3.0-0`) because DSH's
 *   `evaluatePluginCompatibility` checks with `includePrerelease: true`.
 * - Verifies every listed release satisfies the range under BOTH DSH's
 *   `includePrerelease: true` gate and npm's strict peer resolution.
 * - Fails closed on unknown or malformed CLI flags via strict `parseArgs`.
 * - Optionally queries the npm registry (`--check-registry`) with an explicit
 *   timeout to confirm the published `latest` DSH release is verified.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HARNESS_PACKAGE_PATTERN = /^@deepseek-ai\/dsh(-|$)/u;
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const NUMERIC_IDENTIFIER = /^\d+$/u;
const RANGE_ALTERNATIVE_PATTERN = /^>=(\S+) <(\S+)$/u;
const ALTERNATIVE_SEPARATOR = '||';
const LOWEST_PRERELEASE = 0;
const FORBIDDEN_CHANNEL_PATTERN = /(?:^|\.)alpha(?:\.|$)/iu;
const REGISTRY_URL = 'https://registry.npmjs.org/@deepseek-ai%2Fdsh';
const REGISTRY_TIMEOUT_MS = 30_000;
const WORKSPACE_FILE = 'pnpm-workspace.yaml';
const RELEASE_AGE_PATTERN = /^minimumReleaseAge:\s*(\d+)\s*$/mu;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T/u;
const MS_PER_MINUTE = 60_000;

/** Filters an object map to `@deepseek-ai/dsh` and `@deepseek-ai/dsh-*` entries. */
function harnessEntries(table) {
  return Object.entries(table ?? {}).filter(([name]) => HARNESS_PACKAGE_PATTERN.test(name));
}

/** Parses one strict X.Y.Z[-prerelease] semver string. */
function parseVersion(value) {
  const match = VERSION_PATTERN.exec(value ?? '');
  if (match === null) throw new Error(`unsupported version: ${String(value)}`);
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease:
      match[4] === undefined
        ? []
        : match[4].split('.').map((part) => (NUMERIC_IDENTIFIER.test(part) ? Number(part) : part)),
  };
}

/** Compares two semver prerelease identifiers per SemVer 2.0.0 precedence. */
function compareIdentifiers(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'number') return -1;
  if (typeof right === 'number') return 1;
  if (left === right) return 0;
  return left > right ? 1 : -1;
}

/** Orders two parsed semver versions (prereleases precede their release). */
function compareParsed(a, b) {
  for (let index = 0; index < a.numbers.length; index += 1) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] - b.numbers[index];
  }
  if (a.prerelease.length === 0) return b.prerelease.length === 0 ? 0 : 1;
  if (b.prerelease.length === 0) return -1;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < maxLen; index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const order = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (order !== 0) return order;
  }
  return 0;
}

/** Returns whether two parsed versions share the exact same X.Y.Z tuple. */
function sameTuple(a, b) {
  return a.numbers.every((num, index) => num === b.numbers[index]);
}

/** Parses bounded `>=lower <upper` alternatives separated by `||`. */
function parseRange(declared) {
  if (typeof declared !== 'string' || declared.trim().length === 0) return undefined;
  const alternatives = [];
  for (const part of declared.split(ALTERNATIVE_SEPARATOR)) {
    const match = RANGE_ALTERNATIVE_PATTERN.exec(part.trim());
    if (match === null) return undefined;
    try {
      const lower = parseVersion(match[1]);
      const upper = parseVersion(match[2]);
      if (compareParsed(lower, upper) >= 0) return undefined;
      alternatives.push({ lower, upper, lowerRaw: match[1], upperRaw: match[2] });
    } catch {
      return undefined;
    }
  }
  return alternatives;
}

/** Evaluates a version against parsed range alternatives under DSH or npm prerelease rules. */
function satisfiesRange(alternatives, version, includePrerelease) {
  const parsed = parseVersion(version);
  return alternatives.some(
    ({ lower, upper }) =>
      compareParsed(parsed, lower) >= 0 &&
      compareParsed(parsed, upper) < 0 &&
      (parsed.prerelease.length === 0 ||
        includePrerelease ||
        [lower, upper].some((bound) => bound.prerelease.length > 0 && sameTuple(bound, parsed))),
  );
}

/** Formats a parsed version back into canonical semver text. */
function formatVersion(version) {
  const base = version.numbers.join('.');
  return version.prerelease.length === 0 ? base : `${base}-${version.prerelease.join('.')}`;
}

/** Checks range syntax, `-0` upper ceilings, and exclusion of alpha bounds. */
function checkRangeShape(compatibility, problems) {
  const alternatives = parseRange(compatibility);
  if (alternatives === undefined) {
    problems.push(
      `dsh.compatibility.dsh must declare bounded ">=lower <upper-0" alternatives, found ${String(compatibility)}`,
    );
    return undefined;
  }
  for (const alternative of alternatives) {
    const { lower, upper, lowerRaw, upperRaw } = alternative;
    if (FORBIDDEN_CHANNEL_PATTERN.test(lowerRaw) || FORBIDDEN_CHANNEL_PATTERN.test(upperRaw)) {
      problems.push(
        `dsh.compatibility.dsh must not target alpha channels: >=${lowerRaw} <${upperRaw}`,
      );
    }
    if (upper.prerelease.length !== 1 || upper.prerelease[0] !== LOWEST_PRERELEASE) {
      problems.push(
        `upper bound <${formatVersion(upper)} admits its own prereleases under DSH includePrerelease; use <${upper.numbers.join('.')}-${LOWEST_PRERELEASE}`,
      );
    }
    const nextLinePrerelease = `${upper.numbers.join('.')}-rc.1`;
    if (satisfiesRange([alternative], nextLinePrerelease, true)) {
      problems.push(
        `range alternative >=${lowerRaw} <${upperRaw} unexpectedly admits ${nextLinePrerelease}`,
      );
    }
    if (lower.prerelease.length > 0) {
      const sameLineAlpha = `${lower.numbers.join('.')}-alpha.1`;
      if (satisfiesRange(alternatives, sameLineAlpha, true)) {
        problems.push(`range ${compatibility} must reject alpha release ${sameLineAlpha}`);
      }
    }
  }
  return alternatives;
}

/** Verifies `dshReleases` entries are compatible, non-alpha, and accepted by both DSH and npm. */
function checkVerifiedReleases(alternatives, compatibility, releaseMap, problems) {
  const entries = Object.entries(releaseMap ?? {});
  if (entries.length === 0) {
    problems.push('dsh.compatibility.dshReleases must list at least one verified release');
    return [];
  }
  const releases = [];
  for (const [release, status] of entries) {
    if (status !== 'compatible') {
      problems.push(
        `dsh.compatibility.dshReleases["${release}"] must be "compatible", got ${String(status)}`,
      );
    }
    if (FORBIDDEN_CHANNEL_PATTERN.test(release)) {
      problems.push(`dsh.compatibility.dshReleases must not list alpha release ${release}`);
    }
    try {
      parseVersion(release);
    } catch {
      problems.push(`dsh.compatibility.dshReleases contains invalid semver "${release}"`);
      continue;
    }
    releases.push(release);
    if (alternatives === undefined) continue;
    if (!satisfiesRange(alternatives, release, true)) {
      problems.push(`verified release ${release} falls outside range ${compatibility}`);
    } else if (!satisfiesRange(alternatives, release, false)) {
      problems.push(
        `verified release ${release} is refused by npm strict peer resolution for ${compatibility}`,
      );
    }
  }
  return releases;
}

/** Verifies zero runtime dependencies, matching `engines.dsh`, and matching DSH peers. */
function checkRuntimeDepsEnginesAndPeers(manifest, compatibility, problems) {
  const runtimeDeps = Object.keys(manifest.dependencies ?? {});
  if (runtimeDeps.length > 0) {
    problems.push(
      `runtime dependencies must remain empty (zero-dependency contract), found: ${runtimeDeps.join(', ')}`,
    );
  }
  if (manifest.engines?.dsh !== compatibility) {
    problems.push(
      `engines.dsh (${String(manifest.engines?.dsh)}) must match dsh.compatibility.dsh (${String(compatibility)})`,
    );
  }
  const dshPeers = harnessEntries(manifest.peerDependencies);
  if (dshPeers.length === 0) {
    problems.push('peerDependencies must declare at least one @deepseek-ai/dsh* peer');
  }
  for (const [name, declared] of dshPeers) {
    if (declared !== compatibility) {
      problems.push(`peer ${name} declares ${declared}, expected ${String(compatibility)}`);
    }
  }
}

/** Verifies all `@deepseek-ai/dsh*` devDependencies compile against one verified release. */
function checkCompiledDevDeps(manifest, releases, problems) {
  const compiled = harnessEntries(manifest.devDependencies);
  if (compiled.length === 0) {
    problems.push('devDependencies compile against no @deepseek-ai/dsh* package');
    return [];
  }
  const versions = new Set(compiled.map(([, version]) => version));
  if (versions.size > 1) {
    problems.push(
      `harness devDependencies pin ${versions.size} versions (${[...versions].join(', ')}), expected 1`,
    );
  }
  for (const version of versions) {
    if (!releases.includes(version)) {
      problems.push(
        `harness devDependencies pin ${version}, which is not in dsh.compatibility.dshReleases`,
      );
    }
  }
  return [...versions];
}

/**
 * Computes the end of the release-age quarantine window for a publish timestamp,
 * returning undefined on unread policy or invalid timestamps so callers fail closed.
 */
function releaseAgeEnd(publishedAt) {
  const age = RELEASE_AGE_PATTERN.exec(readFileSync(resolve(ROOT, WORKSPACE_FILE), 'utf8'));
  if (age === null || Number(age[1]) <= 0) return undefined;
  if (typeof publishedAt !== 'string' || !ISO_TIMESTAMP_PATTERN.test(publishedAt)) {
    return undefined;
  }
  const published = Date.parse(publishedAt);
  if (Number.isNaN(published)) return undefined;
  return published + Number(age[1]) * MS_PER_MINUTE;
}

/** Records a problem unless an unverified latest is still inside release-age quarantine. */
function checkUnverifiedLatest(latest, publishedAt, problems) {
  const ageEnd = releaseAgeEnd(publishedAt);
  if (ageEnd === undefined) {
    problems.push(`cannot read the release-age window for ${latest}`);
    return;
  }
  if (Date.now() < ageEnd) {
    console.log(
      `harness-matrix: registry latest ${latest} is not verified; the bump is due when its release-age window ends at ${new Date(ageEnd).toISOString()}`,
    );
    return;
  }
  problems.push(`npm latest @deepseek-ai/dsh is ${latest}, which is not verified in dshReleases`);
}

/** Queries npm registry dist-tags with an explicit timeout to ensure latest DSH is verified. */
async function checkRegistryLatest(releases, problems) {
  let metadata;
  try {
    const response = await fetch(REGISTRY_URL, {
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    });
    if (!response.ok) {
      problems.push(`registry lookup returned HTTP ${response.status}`);
      return;
    }
    metadata = await response.json();
  } catch (error) {
    problems.push(
      `registry lookup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  const latest = metadata?.['dist-tags']?.latest;
  if (typeof latest !== 'string') {
    problems.push('registry response missing dist-tags.latest');
    return;
  }
  if (!releases.includes(latest)) {
    checkUnverifiedLatest(latest, metadata?.time?.[latest], problems);
    return;
  }
  console.log(`harness-matrix: registry latest ${latest} is verified`);
}

/** Entrypoint checking the compatibility matrix offline and optionally against npm. */
async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      manifest: { type: 'string' },
      'check-registry': { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const manifestPath = resolve(ROOT, values.manifest ?? 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const compatibility = manifest.dsh?.compatibility?.dsh;
  const releaseMap = manifest.dsh?.compatibility?.dshReleases;
  const problems = [];

  const alternatives = checkRangeShape(compatibility, problems);
  const releases = checkVerifiedReleases(alternatives, compatibility, releaseMap, problems);
  checkRuntimeDepsEnginesAndPeers(manifest, compatibility, problems);
  const compiledVersions = checkCompiledDevDeps(manifest, releases, problems);

  if (values['check-registry']) {
    await checkRegistryLatest(releases, problems);
  }

  if (problems.length > 0) {
    console.error('harness-matrix: failed');
    for (const problem of problems) {
      console.error(`  - ${problem}`);
    }
    process.exit(1);
  }
  console.log(
    `harness-matrix: ok (${releases.length} verified: ${releases.join(', ')}; compiled ${compiledVersions.join(', ')}; range "${compatibility}")`,
  );
}

await main();
