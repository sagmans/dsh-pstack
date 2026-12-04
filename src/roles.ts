/**
 * User-local role configuration loader, boundary validator, and prompt renderer.
 *
 * Keeps role-to-model overrides strictly inside a validated user-local JSON
 * file (`<dshHome>/pstack/roles.json`) rather than Cursor `.mdc` rules or
 * unchecked text interpolation, preventing prompt-framing injection and
 * ensuring malformed local configs degrade gracefully without breaking skill
 * loading.
 *
 * @module roles
 */

import { constants as fsConstants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  formatPromptPath,
  isNotFoundFsError,
  isPlainRecord,
  isSafeAbsolutePath,
  sanitizePromptText,
} from './guards.js';

/** Supported schema version for user-local pstack role JSON files. */
export const ROLES_SCHEMA_VERSION = 1 as const;

/** Default relative subpath inside DSH_HOME for the user-local roles file. */
const DEFAULT_ROLES_SUBDIR = 'pstack';
const DEFAULT_ROLES_FILENAME = 'roles.json';
const DEFAULT_DSH_HOME_DIRNAME = '.dsh';

/** Defensive bounds on user-local role files and route values. */
const MAX_ROLES_FILE_BYTES = 64 * 1024;
const MAX_ROLES_SIZE_REASON = `roles file exceeds ${MAX_ROLES_FILE_BYTES} byte limit`;
const READ_CHUNK_BYTES = 8 * 1024;
const MAX_IDENTIFIER_LENGTH = 128;
const MAX_PANEL_ENTRIES = 16;
const MAX_DIAGNOSTIC_TOKEN_LENGTH = 48;

/** Alias meaning a role inherits the parent session's active route. */
export const INHERIT_PARENT_ALIAS = 'inherit-parent' as const;

/** Allowed reasoning budgets matching upstream `/setup-pstack`. */
export const PSTACK_BUDGETS = ['large', 'medium', 'small'] as const;
export type PstackBudget = (typeof PSTACK_BUDGETS)[number];

/** Canonical single-route role keys from upstream pstack v0.15.51. */
export const PSTACK_SINGLE_ROLES = [
  'feature, refactoring',
  'bug-fix',
  'perf-issue',
  'hillclimb',
  'judgment and prose',
  'swarm workers',
] as const;
export type PstackSingleRole = (typeof PSTACK_SINGLE_ROLES)[number];

/** Canonical multi-runner panel role keys from upstream pstack v0.15.51. */
export const PSTACK_PANEL_ROLES = [
  'arena runners',
  'arena cross-judge pool',
  'interrogate reviewers',
] as const;
export type PstackPanelRole = (typeof PSTACK_PANEL_ROLES)[number];

/** All recognized role names across single-route and panel slots. */
export const PSTACK_ROLE_NAMES = [...PSTACK_SINGLE_ROLES, ...PSTACK_PANEL_ROLES] as const;
export type PstackRoleName = (typeof PSTACK_ROLE_NAMES)[number];

const BUDGET_SET: ReadonlySet<string> = new Set(PSTACK_BUDGETS);
const SINGLE_ROLE_SET: ReadonlySet<string> = new Set(PSTACK_SINGLE_ROLES);
const PANEL_ROLE_SET: ReadonlySet<string> = new Set(PSTACK_PANEL_ROLES);
const ALLOWED_TOP_LEVEL_KEYS = new Set(['schemaVersion', 'budget', 'roles']);
const ALLOWED_ROUTE_KEYS = new Set(['provider', 'model', 'reasoningEffort']);

/**
 * Restricts provider, model, and effort identifiers to safe printable route
 * characters so untrusted file bytes cannot inject Markdown tables, XML tags,
 * newlines, or control sequences into loaded skill prompts.
 */
const SAFE_ROUTE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** One explicit DSH subagent route (provider + model + optional reasoning effort). */
export interface PstackModelRoute {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/** One role assignment: inherit the parent route or target a verified DSH route. */
export type PstackRoleTarget = typeof INHERIT_PARENT_ALIAS | PstackModelRoute;

/** Validated per-role override map stored in user-local `roles.json`. */
export type PstackRoleAssignments = {
  readonly [K in PstackSingleRole]?: PstackRoleTarget;
} & {
  readonly [K in PstackPanelRole]?: readonly PstackRoleTarget[];
};

/** Validated root structure of user-local `roles.json`. */
export interface PstackRolesConfig {
  readonly schemaVersion: typeof ROLES_SCHEMA_VERSION;
  readonly budget: PstackBudget;
  readonly roles: PstackRoleAssignments;
}

/** Discriminated result of validating arbitrary external role JSON. */
export type RolesValidationResult =
  | { readonly ok: true; readonly config: PstackRolesConfig }
  | { readonly ok: false; readonly reason: string };

/** Discriminated result of loading the user-local roles file from disk. */
export type RolesLoadResult =
  | { readonly status: 'absent'; readonly path: string }
  | { readonly status: 'valid'; readonly path: string; readonly config: PstackRolesConfig }
  | { readonly status: 'invalid'; readonly path: string; readonly reason: string };

/** Internal validation exception caught once at `validateRolesConfig`. */
class RoleValidationError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'RoleValidationError';
  }
}

/** Mutable builder matching `PstackRoleAssignments` without runtime type casts. */
type MutableRoleAssignments = {
  [K in PstackSingleRole]?: PstackRoleTarget;
} & {
  [K in PstackPanelRole]?: readonly PstackRoleTarget[];
};

/** Type guard narrowing a validated budget string to `PstackBudget`. */
function isBudget(value: unknown): value is PstackBudget {
  return typeof value === 'string' && BUDGET_SET.has(value);
}

/** Type guard narrowing a role key to a canonical single-route role. */
function isSingleRole(key: string): key is PstackSingleRole {
  return SINGLE_ROLE_SET.has(key);
}

/** Type guard narrowing a role key to a canonical panel role. */
function isPanelRole(key: string): key is PstackPanelRole {
  return PANEL_ROLE_SET.has(key);
}

/** Expands a leading `~` or `~/` prefix against the OS home directory, matching `dsh-home-paths`. */
function expandHomePrefix(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/**
 * Resolves the default user-local roles JSON path inside DSH_HOME without
 * touching Cursor directories or workspace-tracked files.
 *
 * Matches `@deepseek-ai/dsh-home-paths` (`resolveDshHome`): any non-blank
 * `DSH_HOME` (including relative sandbox paths and `~/` prefixes) resolves via
 * `path.resolve`, so sandboxed DSH sessions never fall back to live `~/.dsh`.
 */
export function resolveDefaultRolesPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configuredHome = env.DSH_HOME?.trim();
  const dshHome =
    configuredHome !== undefined && configuredHome.length > 0
      ? resolve(expandHomePrefix(configuredHome))
      : join(homedir(), DEFAULT_DSH_HOME_DIRNAME);
  return join(dshHome, DEFAULT_ROLES_SUBDIR, DEFAULT_ROLES_FILENAME);
}

/** Strips control characters and markup delimiters from untrusted keys in diagnostics. */
function sanitizeDiagnosticToken(value: string): string {
  const cleaned = value
    .replaceAll(/[^A-Za-z0-9._,\- ]/g, '?')
    .slice(0, MAX_DIAGNOSTIC_TOKEN_LENGTH);
  return cleaned.length > 0 ? cleaned : '(empty)';
}

/** Extracts a safe errno code string from a filesystem error without leaking raw OS paths. */
function safeErrnoLabel(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'IO_ERROR';
}

/** Validates one route identifier against safe token grammar and max length. */
function parseRouteToken(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH) {
    throw new RoleValidationError(
      `${label} must be a non-empty string up to ${MAX_IDENTIFIER_LENGTH} chars`,
    );
  }
  if (!SAFE_ROUTE_TOKEN_PATTERN.test(value)) {
    throw new RoleValidationError(`${label} contains unsupported characters`);
  }
  return value;
}

/** Validates one single role target (`"inherit-parent"` or explicit route object). */
function parseRoleTarget(value: unknown, label: string): PstackRoleTarget {
  if (value === INHERIT_PARENT_ALIAS) return INHERIT_PARENT_ALIAS;
  if (!isPlainRecord(value)) {
    throw new RoleValidationError(`${label} must be "${INHERIT_PARENT_ALIAS}" or a route object`);
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_ROUTE_KEYS.has(key)) {
      throw new RoleValidationError(
        `${label} has unknown property "${sanitizeDiagnosticToken(key)}"`,
      );
    }
  }
  const provider = parseRouteToken(value.provider, `${label}.provider`);
  const model = parseRouteToken(value.model, `${label}.model`);
  if (value.reasoningEffort === undefined) {
    return { provider, model };
  }
  const reasoningEffort = parseRouteToken(value.reasoningEffort, `${label}.reasoningEffort`);
  return { provider, model, reasoningEffort };
}

/** Validates one panel role array (1..MAX_PANEL_ENTRIES targets). */
function parsePanelTargets(value: unknown, roleName: string): readonly PstackRoleTarget[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PANEL_ENTRIES) {
    throw new RoleValidationError(
      `role "${roleName}" must be an array of 1 to ${MAX_PANEL_ENTRIES} entries`,
    );
  }
  return value.map((entry, index) => parseRoleTarget(entry, `roles["${roleName}"][${index}]`));
}

/** Validates the `roles` map entry by entry against canonical single and panel role names. */
function parseRolesMap(rawRoles: unknown): PstackRoleAssignments {
  if (!isPlainRecord(rawRoles)) {
    throw new RoleValidationError('"roles" must be a JSON object');
  }
  const roles: MutableRoleAssignments = {};
  for (const [roleName, rawValue] of Object.entries(rawRoles)) {
    if (isSingleRole(roleName)) {
      roles[roleName] = parseRoleTarget(rawValue, `roles["${roleName}"]`);
      continue;
    }
    if (isPanelRole(roleName)) {
      roles[roleName] = parsePanelTargets(rawValue, roleName);
      continue;
    }
    throw new RoleValidationError(`unknown role "${sanitizeDiagnosticToken(roleName)}"`);
  }
  return roles;
}

/**
 * Validates parsed external role JSON fail-closed at the trust boundary.
 *
 * Exported for both runtime skill loading and automated smoke verification.
 */
export function validateRolesConfig(raw: unknown): RolesValidationResult {
  try {
    if (!isPlainRecord(raw)) {
      throw new RoleValidationError('root value must be a JSON object');
    }
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
        throw new RoleValidationError(
          `unknown top-level property "${sanitizeDiagnosticToken(key)}"`,
        );
      }
    }
    if (raw.schemaVersion !== ROLES_SCHEMA_VERSION) {
      throw new RoleValidationError(`schemaVersion must be ${ROLES_SCHEMA_VERSION}`);
    }
    if (!isBudget(raw.budget)) {
      throw new RoleValidationError(`budget must be one of: ${PSTACK_BUDGETS.join(', ')}`);
    }
    const roles = parseRolesMap(raw.roles);
    return {
      ok: true,
      config: { schemaVersion: ROLES_SCHEMA_VERSION, budget: raw.budget, roles },
    };
  } catch (error) {
    if (error instanceof RoleValidationError) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
}

/** Internal result of reading the user-local roles file before JSON parsing. */
type RolesFileReadResult =
  | { readonly status: 'absent' }
  | { readonly status: 'read'; readonly text: string }
  | { readonly status: 'invalid'; readonly reason: string };

/** Reads an already-opened regular file handle strictly up to `MAX_ROLES_FILE_BYTES`. */
async function readBoundedUtf8(
  handle: FileHandle,
  signal?: AbortSignal,
): Promise<Exclude<RolesFileReadResult, { readonly status: 'absent' }>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);

  while (true) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > MAX_ROLES_FILE_BYTES) {
      return { status: 'invalid', reason: MAX_ROLES_SIZE_REASON };
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }

  return { status: 'read', text: Buffer.concat(chunks, totalBytes).toString('utf8') };
}

/**
 * Opens, validates, and reads the roles file from a single non-blocking file
 * descriptor, always closing the descriptor before returning so callers never
 * hold OS handles across JSON parsing or schema validation.
 */
async function readRolesFileText(
  rolesPath: string,
  signal?: AbortSignal,
): Promise<RolesFileReadResult> {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(rolesPath, openFlags);
  } catch (error) {
    signal?.throwIfAborted();
    if (isNotFoundFsError(error)) return { status: 'absent' };
    return { status: 'invalid', reason: `unable to open roles file (${safeErrnoLabel(error)})` };
  }

  try {
    signal?.throwIfAborted();
    const fileInfo = await handle.stat();
    signal?.throwIfAborted();
    if (!fileInfo.isFile()) {
      return { status: 'invalid', reason: 'roles path must be a regular file' };
    }
    if (fileInfo.size > MAX_ROLES_FILE_BYTES) {
      return { status: 'invalid', reason: MAX_ROLES_SIZE_REASON };
    }
    return await readBoundedUtf8(handle, signal);
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return { status: 'invalid', reason: `unable to read roles file (${safeErrnoLabel(error)})` };
  } finally {
    await handle.close();
  }
}

/**
 * Loads and validates the user-local roles JSON file fail-closed while keeping
 * bundled skills usable when the local file is absent or malformed.
 */
export async function loadRolesConfig(
  rolesPath: string,
  signal?: AbortSignal,
): Promise<RolesLoadResult> {
  if (!isSafeAbsolutePath(rolesPath)) {
    return {
      status: 'invalid',
      path: rolesPath,
      reason: 'roles path must be a safe absolute path',
    };
  }
  signal?.throwIfAborted();

  const fileRead = await readRolesFileText(rolesPath, signal);
  if (fileRead.status === 'absent') {
    return { status: 'absent', path: rolesPath };
  }
  if (fileRead.status === 'invalid') {
    return { status: 'invalid', path: rolesPath, reason: fileRead.reason };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fileRead.text);
  } catch {
    return { status: 'invalid', path: rolesPath, reason: 'invalid JSON syntax' };
  }
  const validation = validateRolesConfig(parsed);
  return validation.ok
    ? { status: 'valid', path: rolesPath, config: validation.config }
    : { status: 'invalid', path: rolesPath, reason: validation.reason };
}

/** Formats one validated role target for prompt display. */
function formatRoleTarget(target: PstackRoleTarget): string {
  if (target === INHERIT_PARENT_ALIAS) return INHERIT_PARENT_ALIAS;
  const base = `${target.provider}/${target.model}`;
  return target.reasoningEffort === undefined
    ? base
    : `${base} (reasoning_effort: ${target.reasoningEffort})`;
}

/**
 * Renders the user-local role state as a safe, self-contained Markdown section
 * embedded into loaded skills. Never interpolates raw unvalidated file text.
 */
export function renderRolesSection(result: RolesLoadResult): string {
  const safePath = formatPromptPath(result.path);
  if (result.status === 'absent') {
    return [
      '#### Active DSH role configuration',
      '',
      `No user-local role file exists at \`${safePath}\`.`,
      'Default to `inherit-parent` (omit `provider`, `model`, and `reasoning_effort` on `subagent`), or run `/setup-pstack` to configure verified routes.',
    ].join('\n');
  }
  if (result.status === 'invalid') {
    const safeReason = sanitizePromptText(result.reason);
    return [
      '#### Active DSH role configuration (invalid — using safe fallback)',
      '',
      `The role file at \`${safePath}\` failed validation (${safeReason}) and was ignored.`,
      'Default to `inherit-parent` until the file is repaired or regenerated with `/setup-pstack`.',
    ].join('\n');
  }
  const lines: string[] = [
    '#### Active DSH role configuration',
    '',
    `Loaded validated schema v${result.config.schemaVersion} config from \`${safePath}\` (budget: \`${result.config.budget}\`).`,
    '',
    '| Role | Assigned DSH route(s) |',
    '| --- | --- |',
  ];
  for (const roleName of PSTACK_SINGLE_ROLES) {
    const target = result.config.roles[roleName] ?? INHERIT_PARENT_ALIAS;
    lines.push(`| ${roleName} | \`${formatRoleTarget(target)}\` |`);
  }
  for (const roleName of PSTACK_PANEL_ROLES) {
    const targets = result.config.roles[roleName];
    const rendered =
      targets === undefined
        ? `\`${INHERIT_PARENT_ALIAS}\``
        : targets.map((entry) => `\`${formatRoleTarget(entry)}\``).join(', ');
    lines.push(`| ${roleName} | ${rendered} |`);
  }
  return lines.join('\n');
}
