/**
 * Shared boundary validation, filesystem-error, and prompt-sanitization guards.
 *
 * Centralizes path safety, POSIX normalization, plain-record checks, and
 * prompt-framing sanitization so `catalog`, `roles`, `adapter`, and `provider`
 * enforce one consistent security boundary with zero duplicated checks.
 *
 * @module guards
 */

import { isAbsolute, sep } from 'node:path';

/** Stateless pattern for `.test()` checks; never carries `/g` to avoid `lastIndex` drift. */
const UNSAFE_PROMPT_CHAR_PATTERN = /[\0\r\n`<>]/;

/** Global pattern reserved exclusively for `.replaceAll()` prompt sanitization. */
const UNSAFE_PROMPT_CHARS_GLOBAL = /[\0\r\n`<>]/g;

/** Checks that an external value is a non-null plain object (not an array). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Normalizes OS-native path separators to forward slashes for portable rendering. */
export function toPosixPath(filePath: string): string {
  return filePath.split(sep).join('/');
}

/** Returns whether a path is absolute and free of control or prompt-framing characters. */
export function isSafeAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !UNSAFE_PROMPT_CHAR_PATTERN.test(value);
}

/** Validates an absolute path fail-closed and returns it narrowed to `string`. */
export function assertSafeAbsolutePath(value: unknown, fieldName: string): string {
  if (!isSafeAbsolutePath(value)) {
    throw new Error(`dsh-pstack: ${fieldName} must be a safe absolute path`);
  }
  return value;
}

/** Strips control characters and Markdown/XML framing delimiters from prompt text. */
export function sanitizePromptText(value: string): string {
  return value.replaceAll(UNSAFE_PROMPT_CHARS_GLOBAL, '');
}

/** Formats a filesystem path into a POSIX, prompt-framing-safe display path. */
export function formatPromptPath(filePath: string): string {
  return sanitizePromptText(toPosixPath(filePath));
}

/** Returns whether a filesystem error indicates a missing path (`ENOENT` / `ENOTDIR`). */
export function isNotFoundFsError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
