/**
 * Native pstack bundled skill provider plugin for DeepSeek Harness (DSH).
 *
 * Contributes the pinned official `cursor/plugins/pstack` skill catalog as a
 * Cordis effect-owned bundled `SkillProvider` at `BUNDLED_SKILL_RANK`, keeping
 * upstream Markdown immutable while applying explicit DSH runtime adaptation
 * and validated user-local role configuration at load time.
 *
 * @module @sagmans/dsh-pstack
 */

import type { Context } from '@deepseek-ai/cordis';
import { applyPstackProvider, PROVIDER_NAME, type PstackPluginConfig } from './provider.js';

/** Cordis plugin name matching `cordis.patch.yml`. */
export const name = PROVIDER_NAME;

/** DSH host services required by this plugin. */
export const inject = ['skills'] as const;

/** Cordis plugin configuration shape. */
export type Config = PstackPluginConfig;

/**
 * Cordis plugin entrypoint registering the bundled pstack skill provider.
 *
 * Lifecycle and cleanup are effect-owned through `ctx.skills.registerProvider`.
 */
export function apply(ctx: Context, config?: Config | null): void {
  applyPstackProvider(ctx, config);
}

export { PROVIDER_NAME, type PstackPluginConfig } from './provider.js';
export {
  INHERIT_PARENT_ALIAS,
  loadRolesConfig,
  PSTACK_BUDGETS,
  PSTACK_PANEL_ROLES,
  PSTACK_ROLE_NAMES,
  PSTACK_SINGLE_ROLES,
  type PstackBudget,
  type PstackModelRoute,
  type PstackPanelRole,
  type PstackRoleAssignments,
  type PstackRoleName,
  type PstackRolesConfig,
  type PstackRoleTarget,
  type PstackSingleRole,
  ROLES_SCHEMA_VERSION,
  type RolesLoadResult,
  type RolesValidationResult,
  resolveDefaultRolesPath,
  validateRolesConfig,
} from './roles.js';
