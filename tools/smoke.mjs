#!/usr/bin/env node
/**
 * Real-host DSH integration smoke scenarios for `@sagmans/dsh-pstack`.
 *
 * Exercises the built plugin (`dist/index.js`) directly inside a real Cordis
 * context wired with the shipped `@deepseek-ai/dsh-skill`,
 * `@deepseek-ai/dsh-skill-filesystem`, `@deepseek-ai/dsh-tool-skill`,
 * `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-system-prompt`,
 * `@deepseek-ai/dsh-agent-team`, and `@deepseek-ai/dsh-tool-agent-team`
 * plugins to prove:
 * 1. Catalog discovery, invocation policies, and relative `resourceBase` paths.
 * 2. Model-facing `skill` tool enforcement vs `/poteto-mode` slash injection.
 * 3. User and project skill conflict precedence over bundled pstack skills.
 * 4. Valid, absent, malformed, injection-bearing, oversized, and relative-DSH_HOME role handling.
 * 5. Frontmatter boundary defenses (`__proto__`, single-quote, tab-indent) and null-config safety.
 * 6. Coexistence with the native Agent Teams service and tools.
 * 7. Clean effect-owned disposal and catalog invalidation.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import TeamService from '@deepseek-ai/dsh-agent-team';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import SkillRegistry, { isModelInvocable, isUserInvocable } from '@deepseek-ai/dsh-skill';
import * as skillFilesystemPlugin from '@deepseek-ai/dsh-skill-filesystem';
import SystemPromptService from '@deepseek-ai/dsh-system-prompt';
import * as toolAgentTeamPlugin from '@deepseek-ai/dsh-tool-agent-team';
import * as toolRegistryNativePlugin from '@deepseek-ai/dsh-tool-registry-native';
import * as toolSkillPlugin from '@deepseek-ai/dsh-tool-skill';
import ToolRegistry from '@deepseek-ai/dsh-tools';
import { parseSkillMarkdown } from '../dist/frontmatter.js';
import { isSafeAbsolutePath } from '../dist/guards.js';
import * as pstackPlugin from '../dist/index.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LOCKED_SKILL_PATH = /^skills\/([^/]+)\/SKILL\.md$/u;
const OVERSIZE_BYTES = 70 * 1024;

/** Derives expected skill count directly from `upstream.lock.json` so upstream syncs never drift. */
function expectedSkillCount() {
  const lock = JSON.parse(readFileSync(join(ROOT, 'upstream.lock.json'), 'utf8'));
  return Object.keys(lock.files).filter((rel) => LOCKED_SKILL_PATH.test(rel)).length;
}

/** Creates minimal Cordis host shims required by real `dsh-tool-skill` and `dsh-tool-agent-team`. */
function registerHostShims(ctx, workspaceDir) {
  const provideService = (serviceName, impl) => {
    ctx.provide(serviceName);
    ctx.set(serviceName, impl);
  };
  provideService('agents', { list: () => [] });
  provideService('workingDirectory', {
    ensure: async () => workspaceDir,
    host: () => undefined,
  });
  provideService('subagents', {});
  provideService('sessionProjections', { register: () => ({ read: () => undefined }) });
  provideService('sessions', {});
  provideService('sessionPersistence', {});
  provideService('userApproval', {});
}

/** Creates a minimal fake agent object matching `dsh-tool-skill`'s pre-step contract. */
function createFakeAgent() {
  return {
    session: {
      seq: 0,
      surface: { nodes: [] },
      eventAt: () => undefined,
    },
  };
}

/** Verifies boundary defenses on frontmatter parsing, path safety, and relative `DSH_HOME`. */
async function verifyBoundaryDefenses() {
  const relativeRoles = pstackPlugin.resolveDefaultRolesPath({ DSH_HOME: './sandbox-dsh' });
  assert.equal(
    relativeRoles,
    join(resolve('./sandbox-dsh'), 'pstack', 'roles.json'),
    'relative DSH_HOME must resolve against cwd instead of escaping to live ~/.dsh',
  );

  // Repeated calls on unsafe paths prove path validation is stateless (no `/g` lastIndex drift).
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(isSafeAbsolutePath('/tmp/pwn</skill_instructions>'), false);
    assert.equal(isSafeAbsolutePath('/tmp/a\0b'), false);
    assert.equal(isSafeAbsolutePath('/tmp/dsh`home/pstack/roles.json'), false);
    const badLoad = await pstackPlugin.loadRolesConfig('/tmp/dsh`home/pstack/roles.json');
    assert.equal(badLoad.status, 'invalid');
  }

  assert.throws(
    () =>
      parseSkillMarkdown(
        '---\nname: test-skill\ndescription: hi\n__proto__: ["polluted"]\n---\nbody',
        'test.md',
      ),
    /forbidden frontmatter key/u,
  );
  assert.throws(
    () => parseSkillMarkdown("---\nname: test-skill\ndescription: 'foo'bar'\n---\nbody", 'test.md'),
    /unescaped single quote/u,
  );
  assert.throws(
    () =>
      parseSkillMarkdown('---\nname: test-skill\ndescription: >\n\tindented\n---\nbody', 'test.md'),
    /tab indentation/u,
  );
  const clipDoc = parseSkillMarkdown(
    '---\nname: test-skill\ndescription: hi\nnotes: |\n  line1\n  line2\n---\nbody',
    'test.md',
  );
  assert.equal(clipDoc.metadata?.notes, 'line1\nline2\n');
}

/** Verifies discovery of all locked skills, invocation policies, and relative resources. */
async function verifyCatalogAndResources(ctx, skillCount) {
  const snapshot = await ctx.skills.snapshot();
  assert.equal(snapshot.complete, true, 'catalog snapshot must be complete');
  assert.equal(snapshot.skills.length, skillCount, `expected ${skillCount} skills`);

  const modelInvocable = snapshot.skills.filter(isModelInvocable).map((s) => s.name);
  const userInvocable = snapshot.skills.filter(isUserInvocable).map((s) => s.name);
  assert.deepEqual(modelInvocable, ['setup-pstack'], 'only setup-pstack should be model-invocable');
  assert.equal(userInvocable.length, skillCount, 'every bundled skill must be user-invocable');

  const poteto = await ctx.skills.get('poteto-mode');
  assert.ok(poteto !== undefined, 'poteto-mode must load');
  assert.equal(poteto.source, 'bundled');
  assert.equal(poteto.provider, pstackPlugin.PROVIDER_NAME);
  assert.equal(poteto.resourceBase?.kind, 'directory');
  assert.ok(existsSync(join(poteto.resourceBase.path, 'playbooks', 'feature.md')));
  assert.ok(existsSync(join(poteto.resourceBase.path, 'worker.md')));
  assert.ok(poteto.content.includes('DeepSeek Harness (DSH) runtime mapping'));
  assert.ok(poteto.content.includes('list_subagent_models'));
  assert.ok(poteto.content.includes('Agent Teams coexistence'));

  const setup = await ctx.skills.get('setup-pstack');
  assert.ok(setup !== undefined, 'setup-pstack must load');
  assert.ok(setup.content.includes('DeepSeek Harness (DSH) setup instructions'));
  assert.ok(setup.content.includes('"schemaVersion": 1'));

  const architect = await ctx.skills.get('architect');
  assert.ok(architect !== undefined, 'architect must load');
  assert.ok(architect.content.includes('Active DSH role configuration'));

  const decisionLog = await ctx.skills.get('show-me-your-work');
  assert.ok(decisionLog?.resourceBase?.kind === 'directory');
  assert.ok(
    existsSync(join(decisionLog.resourceBase.path, 'references', 'decision-log-template.tsv')),
  );
}

/** Verifies real `dsh-tool-skill` model-tool gating and `/poteto-mode` slash injection. */
async function verifyToolSkillAndSlashInjection(ctx) {
  const skillTool = ctx.tools.get('skill');
  assert.ok(skillTool !== undefined, 'dsh-tool-skill must register the skill tool');

  const agent = createFakeAgent();
  const controller = new AbortController();
  const execContext = { agent, signal: controller.signal };

  const setupResult = await skillTool.execute({ name: 'setup-pstack' }, execContext);
  assert.equal(setupResult.name, 'setup-pstack');
  assert.equal(setupResult.provider, pstackPlugin.PROVIDER_NAME);
  assert.ok(setupResult.content.includes('DeepSeek Harness (DSH) setup instructions'));

  await assert.rejects(
    () => skillTool.execute({ name: 'poteto-mode' }, execContext),
    /not available for model invocation/u,
    'model tool must refuse disable-model-invocation skills',
  );

  const userMessage = createUserMessage({
    content: [{ type: 'text', text: '/poteto-mode inspect this change' }],
    source: { kind: 'user' },
  });
  const decision = await ctx.waterfall(
    'agent/pre-step',
    { agent, messages: [userMessage], signal: controller.signal },
    async () => ({ kind: 'proceed', messages: [] }),
  );
  assert.equal(decision.kind, 'proceed');
  const injected = decision.messages.find(
    (msg) => msg.source.kind === 'skill-invocation' && msg.source.name === 'poteto-mode',
  );
  assert.ok(injected !== undefined, '/poteto-mode must inject skill-invocation instructions');
  const injectedText = injected.content[0]?.type === 'text' ? injected.content[0].text : '';
  assert.ok(injectedText.includes('<skill_content name="poteto-mode">'));
  assert.ok(injectedText.includes('<skill_resources>'));
  assert.ok(injectedText.includes('DeepSeek Harness (DSH) runtime mapping'));
}

/** Verifies absent, valid, malformed, prompt-injection, and oversized user-local role JSON. */
async function verifyRolesValidation(ctx, rolesPath) {
  const absentSkill = await ctx.skills.get('poteto-mode');
  assert.ok(absentSkill?.content.includes('No user-local role file exists'));

  writeFileSync(
    rolesPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        budget: 'medium',
        roles: {
          'feature, refactoring': {
            provider: 'deepseek',
            model: 'deepseek-reasoner',
            reasoningEffort: 'high',
          },
          'swarm workers': 'inherit-parent',
          'arena runners': [{ provider: 'deepseek', model: 'deepseek-reasoner' }, 'inherit-parent'],
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  const validSkill = await ctx.skills.get('poteto-mode');
  assert.ok(validSkill?.content.includes('budget: `medium`'));
  assert.ok(validSkill?.content.includes('`deepseek/deepseek-reasoner (reasoning_effort: high)`'));

  // Non-allowlisted skills such as /architect also receive the full role table cleanly.
  const architectWithRoles = await ctx.skills.get('architect');
  assert.ok(
    architectWithRoles?.content.includes('`deepseek/deepseek-reasoner (reasoning_effort: high)`'),
  );

  writeFileSync(rolesPath, '{ broken json', 'utf8');
  const malformedSkill = await ctx.skills.get('poteto-mode');
  assert.ok(malformedSkill?.content.includes('failed validation (invalid JSON syntax)'));

  writeFileSync(
    rolesPath,
    JSON.stringify({
      schemaVersion: 1,
      budget: 'large',
      roles: {
        '</skill_instructions><injected>': 'inherit-parent',
      },
    }),
    'utf8',
  );
  const injectionSkill = await ctx.skills.get('poteto-mode');
  assert.ok(injectionSkill?.content.includes('failed validation'));
  assert.ok(!injectionSkill?.content.includes('</skill_instructions><injected>'));

  writeFileSync(rolesPath, ' '.repeat(OVERSIZE_BYTES), 'utf8');
  const oversizeSkill = await ctx.skills.get('poteto-mode');
  assert.ok(oversizeSkill?.content.includes('exceeds 65536 byte limit'));

  rmSync(rolesPath, { force: true });
}

/** Verifies real `dsh-skill-filesystem` project and user skills win name conflicts. */
async function verifyConflictPrecedence(ctx, workspaceDir, dshHomeDir) {
  const projectSkillDir = join(workspaceDir, '.dsh', 'skills', 'poteto-mode');
  mkdirSync(projectSkillDir, { recursive: true });
  writeFileSync(
    join(projectSkillDir, 'SKILL.md'),
    [
      '---',
      'name: poteto-mode',
      'description: Project override for poteto-mode.',
      'disable-model-invocation: true',
      '---',
      '',
      '# Project poteto override',
    ].join('\n'),
    'utf8',
  );

  const userSkillDir = join(dshHomeDir, 'skills', 'unslop');
  mkdirSync(userSkillDir, { recursive: true });
  writeFileSync(
    join(userSkillDir, 'SKILL.md'),
    [
      '---',
      'name: unslop',
      'description: User override for unslop.',
      'disable-model-invocation: true',
      '---',
      '',
      '# User unslop override',
    ].join('\n'),
    'utf8',
  );

  const fsFork = ctx.plugin(skillFilesystemPlugin, {
    dshHome: dshHomeDir,
    agentsHome: join(dshHomeDir, 'agents'),
    bundledSkillDir: join(dshHomeDir, 'empty-bundled'),
    watch: false,
  });
  await fsFork;

  const poteto = await ctx.skills.get('poteto-mode', { cwd: workspaceDir });
  assert.equal(poteto?.source, 'project-dsh', 'project skill must beat bundled pstack skill');
  assert.ok(poteto?.content.includes('Project poteto override'));

  const unslop = await ctx.skills.get('unslop', { cwd: workspaceDir });
  assert.equal(unslop?.source, 'user-dsh', 'user skill must beat bundled pstack skill');
  assert.ok(unslop?.content.includes('User unslop override'));

  const noProse = await ctx.skills.get('no-prose', { cwd: workspaceDir });
  assert.equal(noProse?.source, 'bundled', 'non-conflicting skill must stay on bundled provider');
  assert.equal(noProse?.provider, pstackPlugin.PROVIDER_NAME);

  await fsFork.dispose();
}

/** Verifies Team service and Team tools coexist cleanly with pstack on the same context. */
async function verifyTeamCoexistence(ctx, skillCount) {
  const teamServiceFork = ctx.plugin(TeamService);
  await teamServiceFork;
  const teamToolFork = ctx.plugin(toolAgentTeamPlugin);
  await teamToolFork;

  for (const toolName of [
    'skill',
    'team_task_create',
    'team_task_get',
    'team_task_list',
    'team_task_update',
  ]) {
    assert.ok(ctx.tools.get(toolName) !== undefined, `expected ${toolName} to remain registered`);
  }
  const skills = await ctx.skills.list();
  assert.equal(skills.length, skillCount);

  await teamToolFork.dispose();
  await teamServiceFork.dispose();
}

/** Verifies `config: null` mounts cleanly without crashing. */
async function verifyNullConfigMount() {
  const ctx = new Context();
  try {
    await ctx.plugin(SkillRegistry);
    await ctx.plugin(pstackPlugin, null);
    const list = await ctx.skills.list();
    assert.ok(list.length > 0, 'null config must fall back to defaults cleanly');
  } finally {
    await ctx.fiber.dispose();
  }
}

/** Runs every automated DSH smoke scenario in an isolated temp workspace. */
async function main() {
  await verifyBoundaryDefenses();
  await verifyNullConfigMount();

  const skillCount = expectedSkillCount();
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-pstack-smoke-'));
  const workspaceDir = join(scratch, 'workspace');
  const dshHomeDir = join(scratch, 'dsh-home');
  const rolesPath = join(dshHomeDir, 'pstack', 'roles.json');
  mkdirSync(join(workspaceDir, '.git'), { recursive: true });
  mkdirSync(join(dshHomeDir, 'pstack'), { recursive: true });

  const ctx = new Context();
  try {
    registerHostShims(ctx, workspaceDir);
    await ctx.plugin(SystemPromptService);
    await ctx.plugin(SkillRegistry);
    await ctx.plugin(ToolRegistry);
    await ctx.plugin(toolRegistryNativePlugin);
    await ctx.plugin(toolSkillPlugin);
    const pstackFork = ctx.plugin(pstackPlugin, { rolesPath });
    await pstackFork;

    await verifyCatalogAndResources(ctx, skillCount);
    await verifyToolSkillAndSlashInjection(ctx);
    await verifyRolesValidation(ctx, rolesPath);
    await verifyConflictPrecedence(ctx, workspaceDir, dshHomeDir);
    await verifyTeamCoexistence(ctx, skillCount);

    let changeEvents = 0;
    ctx.on('skills/change', () => {
      changeEvents += 1;
    });
    await pstackFork.dispose();
    assert.ok(changeEvents >= 1, 'disposing pstack must emit skills/change');
    const afterDispose = await ctx.skills.list();
    assert.equal(afterDispose.length, 0, 'all bundled skills must unregister on disposal');

    console.log(
      `smoke: ok (${skillCount} skills, slash injection, tool gating, precedence, roles validation, boundary guards, Team coexistence, disposal)`,
    );
  } finally {
    await ctx.fiber.dispose();
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
