// No import: modules compiled without Node types depend on this one.

export const PROJECT_KEY_MAX_LENGTH = 256;
// C0 (U+0000-001F, covers NUL/\n/\r/\t), DEL (U+007F), C1 (U+0080-009F).
const PROJECT_KEY_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F\u0080-\u009F]/;

export type ProjectKeyValidation =
  | { ok: true }
  | { ok: false; reason: "empty" | "too_long" | "surrounding_whitespace" | "control_char" };

/** Deny-list only: local-path remotes legitimately give non-ASCII, colons and spaces.
 * A write path refuses on rejection, never truncates; a pure read filter may skip the call. */
export function validateProjectKey(value: string): ProjectKeyValidation {
  if (value.length === 0) return { ok: false, reason: "empty" };
  if (value.length > PROJECT_KEY_MAX_LENGTH) return { ok: false, reason: "too_long" };
  if (value.trim() !== value) return { ok: false, reason: "surrounding_whitespace" };
  if (PROJECT_KEY_CONTROL_CHAR_RE.test(value)) return { ok: false, reason: "control_char" };
  return { ok: true };
}

/** Refuses a miscased key, which would open a phantom project; null for a canonical one.
 * Not compared to the normalized remote, which strips a trailing .git a key can carry. */
export function projectKeyCaseRefusal(value: string): string | null {
  const lower = value.toLowerCase();
  return value === lower ? null : `project_key must be lowercase: "${lower}"`;
}
