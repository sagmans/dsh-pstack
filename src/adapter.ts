/**
 * Load-time DSH instruction adapter composer.
 *
 * Keeps immutable upstream pstack files untouched on disk by reading explicit
 * Markdown mapping files from `adapter/` and appending resolved local paths and
 * validated user-local role configuration when a skill body is loaded.
 *
 * @module adapter
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PackageAssetLayout } from './catalog.js';
import { formatPromptPath } from './guards.js';
import { type RolesLoadResult, renderRolesSection } from './roles.js';

/** Adapter Markdown file names stored under `adapter/`. */
const GENERAL_MAPPING_FILENAME = 'dsh-mapping.md';
const SETUP_MAPPING_FILENAME = 'setup-pstack.md';
const SETUP_SKILL_NAME = 'setup-pstack';

/** Upstream agent and mode file names resolved into absolute local pointers. */
const POTETO_AGENT_FILENAME = 'poteto-agent.md';
const COMMENT_SICKO_FILENAME = 'comment-sicko.md';
const POTETO_MODE_SKILL_PATH = 'poteto-mode/SKILL.md';
const POTETO_MODE_WORKER_PATH = 'poteto-mode/worker.md';

/** Inputs required to compose one loaded skill's DSH-adapted instruction body. */
export interface AdaptSkillInput {
  readonly upstreamBody: string;
  readonly layout: PackageAssetLayout;
  readonly roles: RolesLoadResult;
}

/** Reads an adapter Markdown document from `adapter/` respecting caller cancellation. */
async function readAdapterDoc(
  layout: PackageAssetLayout,
  filename: string,
  signal?: AbortSignal,
): Promise<string> {
  const filePath = join(layout.adapterRoot, filename);
  const content = await readFile(filePath, { encoding: 'utf8', signal });
  return content.trim();
}

/** Renders resolved local package paths so delegates never guess Cursor install paths. */
function renderResolvedPathsSection(layout: PackageAssetLayout, rolesPath: string): string {
  return [
    '#### Resolved DSH paths',
    '',
    `- Bundled skills root: \`${formatPromptPath(layout.skillsRoot)}\``,
    `- Poteto mode skill: \`${formatPromptPath(join(layout.skillsRoot, POTETO_MODE_SKILL_PATH))}\``,
    `- Worker kickoff rules: \`${formatPromptPath(join(layout.skillsRoot, POTETO_MODE_WORKER_PATH))}\``,
    `- Poteto delegate prompt: \`${formatPromptPath(join(layout.agentsRoot, POTETO_AGENT_FILENAME))}\``,
    `- Comment Sicko prompt: \`${formatPromptPath(join(layout.agentsRoot, COMMENT_SICKO_FILENAME))}\``,
    `- Upstream pstack guide: \`${formatPromptPath(layout.docsGuideRoot)}\``,
    `- Roles config: \`${formatPromptPath(rolesPath)}\``,
  ].join('\n');
}

/**
 * Loads the adapter Markdown document(s) required for one skill in parallel
 * so callers can overlap them with skill and roles I/O.
 */
export async function loadAdapterDocs(
  layout: PackageAssetLayout,
  skillName: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (skillName === SETUP_SKILL_NAME) {
    return Promise.all([
      readAdapterDoc(layout, GENERAL_MAPPING_FILENAME, signal),
      readAdapterDoc(layout, SETUP_MAPPING_FILENAME, signal),
    ]);
  }
  return [await readAdapterDoc(layout, GENERAL_MAPPING_FILENAME, signal)];
}

/**
 * Produces the complete loaded instruction body by combining verbatim upstream
 * skill text with explicit DSH adapter docs, resolved local paths, and the
 * canonical validated role configuration section.
 */
export function renderAdaptedSkillBody(
  input: AdaptSkillInput,
  adapterDocs: readonly string[],
): string {
  return [
    input.upstreamBody,
    '---',
    ...adapterDocs,
    renderResolvedPathsSection(input.layout, input.roles.path),
    renderRolesSection(input.roles),
  ].join('\n\n');
}
