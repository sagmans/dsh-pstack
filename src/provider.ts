/**
 * Effect-owned DSH bundled skill provider for pstack.
 *
 * Registers with `ctx.skills.registerProvider` at `BUNDLED_SKILL_RANK` so
 * project, custom, runtime, and user skills always outrank bundled pstack
 * skills on name collisions, while preserving relative `resourceBase` paths,
 * native `/name` user invocation, invocation policies, and clean Cordis fiber
 * disposal.
 *
 * @module provider
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  BUNDLED_SKILL_RANK,
  type SkillCandidate,
  type SkillDefinition,
  type SkillLookupOptions,
  type SkillProvider,
  type SkillProviderControl,
  type SkillProviderObservation,
  type SkillSummary,
} from '@deepseek-ai/dsh-skill';
import { loadAdapterDocs, renderAdaptedSkillBody } from './adapter.js';
import {
  type BundledSkillEntry,
  loadLockedSkillEntries,
  type PackageAssetLayout,
  readBundledSkill,
  resolveBundledLocator,
  resolvePackageAssetLayout,
} from './catalog.js';
import type { ParsedSkillDocument } from './frontmatter.js';
import { assertSafeAbsolutePath, isPlainRecord, toPosixPath } from './guards.js';
import { loadRolesConfig, resolveDefaultRolesPath } from './roles.js';

/** Unique provider identifier registered in `ctx.skills`. */
export const PROVIDER_NAME = 'sagmans-pstack';

/** Skill origin bucket reported to DSH discovery consumers. */
const BUNDLED_SKILL_SOURCE = 'bundled' as const;

/** Optional plugin configuration allowing explicit test or profile path overrides. */
export interface PstackPluginConfig {
  /** Absolute override for the package root containing `upstream/`, `adapter/`, and `upstream.lock.json`. */
  readonly assetRoot?: string;
  /** Absolute override for the user-local validated roles JSON file (defaults to `<dshHome>/pstack/roles.json`). */
  readonly rolesPath?: string;
}

/** Shared summary + metadata projection used by both `list()` and `get()`. */
type SkillBaseFields = SkillSummary & {
  readonly metadata?: Readonly<Record<string, unknown>>;
};

/** Merges caller and provider-disposal abort signals into one cancellable signal. */
function combineSignals(
  controlSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): AbortSignal {
  if (callerSignal === undefined) return controlSignal;
  return AbortSignal.any([controlSignal, callerSignal]);
}

/** Projects one loaded upstream skill entry into the shared DSH summary shape. */
function toSkillBase(entry: BundledSkillEntry, document: ParsedSkillDocument): SkillBaseFields {
  return {
    name: document.name,
    description: document.description,
    ...(document.whenToUse !== undefined ? { whenToUse: document.whenToUse } : {}),
    invocation: document.invocation,
    source: BUNDLED_SKILL_SOURCE,
    provider: PROVIDER_NAME,
    resourceBase: { kind: 'directory', path: toPosixPath(entry.skillDir) },
    path: toPosixPath(entry.skillFile),
    ...(document.metadata !== undefined ? { metadata: document.metadata } : {}),
  };
}

/**
 * Cordis `SkillProvider` implementation serving immutable upstream pstack
 * skills with load-time DSH adaptation and deduplicated failure logging.
 */
class PstackSkillProvider implements SkillProvider {
  readonly name = PROVIDER_NAME;
  private readonly reportedFailures = new Map<string, string>();

  constructor(
    private readonly ctx: Context,
    private readonly layout: PackageAssetLayout,
    private readonly rolesPath: string,
    private readonly control: SkillProviderControl,
  ) {}

  private warnOnce(key: string, message: string): void {
    if (this.reportedFailures.get(key) === message) return;
    this.reportedFailures.set(key, message);
    this.ctx.logger.warn(message);
  }

  private clearWarning(key: string): void {
    this.reportedFailures.delete(key);
  }

  readonly list = async (options: SkillLookupOptions): Promise<SkillProviderObservation> => {
    const signal = combineSignals(this.control.signal, options.signal);
    signal.throwIfAborted();
    const entries = await loadLockedSkillEntries(this.layout, signal);
    const reads = await Promise.all(entries.map((entry) => readBundledSkill(entry, signal)));
    const candidates: SkillCandidate[] = [];
    let complete = true;

    for (const read of reads) {
      const warnKey = `skill:${read.entry.skillName}`;
      if (read.kind === 'failed') {
        this.warnOnce(
          warnKey,
          `${PROVIDER_NAME}: skill "${read.entry.skillName}" is unavailable: ${String(read.error)}`,
        );
        if (!read.persistent) complete = false;
        continue;
      }
      this.clearWarning(warnKey);
      candidates.push({
        ...toSkillBase(read.entry, read.document),
        rank: BUNDLED_SKILL_RANK,
        locator: read.entry,
      });
    }

    return { candidates, complete };
  };

  readonly get = async (
    candidate: SkillCandidate,
    options: SkillLookupOptions,
  ): Promise<SkillDefinition | undefined> => {
    const signal = combineSignals(this.control.signal, options.signal);
    signal.throwIfAborted();
    const entry = resolveBundledLocator(candidate.locator, candidate.name, this.layout);
    if (entry === undefined) {
      this.control.invalidate();
      return undefined;
    }

    const [read, roles, adapterDocs] = await Promise.all([
      readBundledSkill(entry, signal),
      loadRolesConfig(this.rolesPath, signal),
      loadAdapterDocs(this.layout, entry.skillName, signal),
    ]);

    const warnKey = `skill:${entry.skillName}`;
    if (read.kind === 'failed') {
      this.warnOnce(
        warnKey,
        `${PROVIDER_NAME}: skill "${entry.skillName}" is unavailable: ${String(read.error)}`,
      );
      if (!read.persistent) throw read.error;
      this.control.invalidate();
      return undefined;
    }
    this.clearWarning(warnKey);

    if (roles.status === 'invalid') {
      this.warnOnce(
        'roles-config',
        `${PROVIDER_NAME}: ignoring invalid roles config at ${roles.path}: ${roles.reason}`,
      );
    } else {
      this.clearWarning('roles-config');
    }

    const content = renderAdaptedSkillBody(
      {
        upstreamBody: read.document.content,
        layout: this.layout,
        roles,
      },
      adapterDocs,
    );

    return {
      ...toSkillBase(entry, read.document),
      content,
    };
  };
}

/**
 * Validates plugin configuration fail-closed and registers the effect-owned
 * pstack bundled skill provider on `ctx.skills`.
 */
export function applyPstackProvider(ctx: Context, rawConfig?: PstackPluginConfig | null): void {
  const config = rawConfig ?? {};
  if (!isPlainRecord(config)) {
    throw new Error('dsh-pstack: config must be a plain object');
  }
  const assetRoot =
    config.assetRoot === undefined
      ? undefined
      : assertSafeAbsolutePath(config.assetRoot, 'assetRoot');
  const rolesPath =
    config.rolesPath === undefined
      ? resolveDefaultRolesPath()
      : assertSafeAbsolutePath(config.rolesPath, 'rolesPath');
  const layout = resolvePackageAssetLayout(assetRoot);
  ctx.skills.registerProvider(
    (control) => new PstackSkillProvider(ctx, layout, rolesPath, control),
  );
}
