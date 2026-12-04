/**
 * Strict, zero-dependency YAML frontmatter parser for bundled `SKILL.md` files.
 *
 * Keeps runtime dependencies at zero while matching `@deepseek-ai/dsh-skill`'s
 * skill-name grammar and `@deepseek-ai/dsh-skill-filesystem`'s exact kebab-case
 * invocation policy keys so bundled skills behave identically to local skills.
 *
 * @module frontmatter
 */

import { isSkillName, type SkillInvocationPolicy } from '@deepseek-ai/dsh-skill';

/** Closing delimiter for a YAML frontmatter block. */
const FRONTMATTER_DELIMITER = '---';

/** Supported top-level scalar/block key pattern for upstream skill frontmatter. */
const KEY_VALUE_PATTERN = /^([a-zA-Z0-9_-]+):(?:[ \t]+(.*)|[ \t]*)$/;

/** Keys forbidden in frontmatter to prevent prototype mutation on metadata objects. */
const FORBIDDEN_METADATA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Legacy camelCase invocation keys rejected to match DSH's local skill parser. */
const LEGACY_INVOCATION_KEYS: Readonly<Record<string, string>> = {
  disableModelInvocation: 'disable-model-invocation',
  modelInvocable: 'disable-model-invocation',
  userInvocable: 'user-invocable',
};

/** Frontmatter fields extracted into first-class SkillCandidate properties. */
const RESERVED_FIELDS = new Set([
  'name',
  'description',
  'whenToUse',
  'disable-model-invocation',
  'user-invocable',
]);

/**
 * Supported folded/literal block scalar headers (clip and strip chomping).
 * Keep-chomping (`>+`, `|+`) is excluded so unsupported semantics fail closed.
 */
const BLOCK_SCALAR_HEADERS = new Set(['>', '>-', '|', '|-']);

/** Structured frontmatter plus stripped Markdown body of one `SKILL.md` file. */
export interface ParsedSkillDocument {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly invocation: SkillInvocationPolicy;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly content: string;
}

/**
 * Error thrown when a bundled `SKILL.md` violates frontmatter or schema rules.
 * Retains the source path so provider diagnostics identify the broken asset.
 */
export class SkillFrontmatterError extends Error {
  readonly filePath: string;

  constructor(filePath: string, detail: string) {
    super(`dsh-pstack frontmatter error in ${filePath}: ${detail}`);
    this.name = 'SkillFrontmatterError';
    this.filePath = filePath;
  }
}

/** Splits raw `SKILL.md` text into frontmatter lines and the Markdown body. */
function splitFrontmatter(
  raw: string,
  filePath: string,
): { readonly headerLines: readonly string[]; readonly body: string } {
  const normalized = raw.replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  if (lines[0] !== FRONTMATTER_DELIMITER) {
    throw new SkillFrontmatterError(filePath, 'missing opening "---" frontmatter delimiter');
  }
  const closingIndex = lines.indexOf(FRONTMATTER_DELIMITER, 1);
  if (closingIndex < 0) {
    throw new SkillFrontmatterError(filePath, 'missing closing "---" frontmatter delimiter');
  }
  return {
    headerLines: lines.slice(1, closingIndex),
    body: lines
      .slice(closingIndex + 1)
      .join('\n')
      .trim(),
  };
}

/** Counts leading ASCII spaces and rejects YAML-illegal tab indentation. */
function countLeadingSpaces(line: string, lineNumber: number, filePath: string): number {
  let spaces = 0;
  while (spaces < line.length && line[spaces] === ' ') {
    spaces += 1;
  }
  if (line[spaces] === '\t') {
    throw new SkillFrontmatterError(filePath, `tab indentation is forbidden on line ${lineNumber}`);
  }
  return spaces;
}

/** Reads an indented YAML folded (`>`) or literal (`|`) block scalar starting at `startIndex`. */
function consumeBlockScalar(
  lines: readonly string[],
  startIndex: number,
  indicator: string,
  filePath: string,
): { readonly value: string; readonly nextIndex: number } {
  const blockLines: string[] = [];
  let indent: number | undefined;
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '') {
      blockLines.push('');
      index += 1;
      continue;
    }
    const leadingSpaces = countLeadingSpaces(line, index + 2, filePath);
    if (leadingSpaces === 0) break;
    if (indent === undefined) indent = leadingSpaces;
    if (leadingSpaces < indent) {
      throw new SkillFrontmatterError(
        filePath,
        `inconsistent block scalar indentation on line ${index + 2}`,
      );
    }
    blockLines.push(line.slice(indent));
    index += 1;
  }

  while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
    blockLines.pop();
  }

  const folded = indicator.startsWith('>');
  const joined = folded ? foldBlockLines(blockLines) : blockLines.join('\n');
  const value = !indicator.endsWith('-') && joined.length > 0 ? `${joined}\n` : joined;
  return { value, nextIndex: index };
}

/** Joins folded YAML lines with spaces while preserving blank-line paragraph breaks. */
function foldBlockLines(lines: readonly string[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line === '') {
      if (current.length > 0) {
        paragraphs.push(current.join(' '));
        current = [];
      }
    } else {
      current.push(line.trim());
    }
  }
  if (current.length > 0) {
    paragraphs.push(current.join(' '));
  }
  return paragraphs.join('\n\n');
}

/** Parses a YAML single-quoted scalar fail-closed against unescaped internal quotes. */
function parseSingleQuotedString(trimmed: string, filePath: string, key: string): string {
  if (!trimmed.endsWith("'") || trimmed.length < 2) {
    throw new SkillFrontmatterError(filePath, `unterminated single-quoted string for "${key}"`);
  }
  const inner = trimmed.slice(1, -1);
  if (inner.replaceAll("''", '').includes("'")) {
    throw new SkillFrontmatterError(filePath, `unescaped single quote in value for "${key}"`);
  }
  return inner.replaceAll("''", "'");
}

/** Parses one inline YAML scalar or JSON-compatible flow array fail-closed. */
function parseInlineValue(rawValue: string, filePath: string, key: string): unknown {
  const trimmed = rawValue.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed.startsWith('"') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed;
    } catch {
      const kind = trimmed.startsWith('"') ? 'double-quoted string' : 'flow array';
      throw new SkillFrontmatterError(filePath, `invalid ${kind} for "${key}"`);
    }
  }
  if (trimmed.startsWith("'")) {
    return parseSingleQuotedString(trimmed, filePath, key);
  }
  return trimmed;
}

/** Parses key-value records into a `Map` while rejecting duplicate, forbidden, or malformed keys. */
function parseHeaderFields(lines: readonly string[], filePath: string): Map<string, unknown> {
  const fields = new Map<string, unknown>();
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      index += 1;
      continue;
    }
    const match = KEY_VALUE_PATTERN.exec(line);
    if (match?.[1] === undefined) {
      throw new SkillFrontmatterError(
        filePath,
        `unsupported frontmatter syntax at line ${index + 2}`,
      );
    }
    const key = match[1];
    if (FORBIDDEN_METADATA_KEYS.has(key)) {
      throw new SkillFrontmatterError(filePath, `forbidden frontmatter key "${key}"`);
    }
    if (fields.has(key)) {
      throw new SkillFrontmatterError(filePath, `duplicate frontmatter key "${key}"`);
    }
    const rawValue = (match[2] ?? '').trim();
    if (BLOCK_SCALAR_HEADERS.has(rawValue)) {
      const block = consumeBlockScalar(lines, index + 1, rawValue, filePath);
      fields.set(key, block.value);
      index = block.nextIndex;
      continue;
    }
    if (rawValue.length === 0) {
      throw new SkillFrontmatterError(filePath, `empty value for frontmatter key "${key}"`);
    }
    fields.set(key, parseInlineValue(rawValue, filePath, key));
    index += 1;
  }

  return fields;
}

/** Extracts normalized invocation booleans while refusing legacy camelCase keys. */
function parseInvocationPolicy(
  fields: ReadonlyMap<string, unknown>,
  filePath: string,
): SkillInvocationPolicy {
  for (const [legacyKey, canonicalKey] of Object.entries(LEGACY_INVOCATION_KEYS)) {
    if (fields.has(legacyKey)) {
      throw new SkillFrontmatterError(
        filePath,
        `legacy key "${legacyKey}" is unsupported; use "${canonicalKey}"`,
      );
    }
  }
  const disableModel = readOptionalBoolean(fields, 'disable-model-invocation', filePath);
  const userInvocable = readOptionalBoolean(fields, 'user-invocable', filePath);
  return {
    modelInvocable: disableModel !== true,
    userInvocable: userInvocable !== false,
  };
}

/** Validates an optional boolean frontmatter flag. */
function readOptionalBoolean(
  fields: ReadonlyMap<string, unknown>,
  key: string,
  filePath: string,
): boolean | undefined {
  if (!fields.has(key)) return undefined;
  const value = fields.get(key);
  if (typeof value !== 'boolean') {
    throw new SkillFrontmatterError(filePath, `key "${key}" must be a boolean`);
  }
  return value;
}

/** Collects non-reserved frontmatter entries into a prototype-safe readonly metadata object. */
function collectExtraMetadata(
  fields: ReadonlyMap<string, unknown>,
): Readonly<Record<string, unknown>> | undefined {
  const entries: [string, unknown][] = [];
  for (const [key, value] of fields) {
    if (RESERVED_FIELDS.has(key)) continue;
    entries.push([key, value]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Parses and validates one upstream `SKILL.md` document.
 *
 * Used by both the runtime skill provider and the offline integrity checker so
 * discovery-time and CI-time frontmatter contracts never drift.
 */
export function parseSkillMarkdown(raw: string, filePath: string): ParsedSkillDocument {
  const { headerLines, body } = splitFrontmatter(raw, filePath);
  const fields = parseHeaderFields(headerLines, filePath);
  const name = fields.get('name');
  if (typeof name !== 'string' || !isSkillName(name)) {
    throw new SkillFrontmatterError(filePath, `invalid kebab-case skill name "${String(name)}"`);
  }
  const description = fields.get('description');
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new SkillFrontmatterError(filePath, 'missing non-empty "description" field');
  }
  const whenToUse = fields.get('whenToUse');
  if (whenToUse !== undefined && (typeof whenToUse !== 'string' || whenToUse.trim().length === 0)) {
    throw new SkillFrontmatterError(filePath, 'optional "whenToUse" must be a non-empty string');
  }
  const invocation = parseInvocationPolicy(fields, filePath);
  const metadata = collectExtraMetadata(fields);

  return {
    name,
    description: description.trim(),
    ...(whenToUse !== undefined ? { whenToUse: whenToUse.trim() } : {}),
    invocation,
    ...(metadata !== undefined ? { metadata } : {}),
    content: body,
  };
}
