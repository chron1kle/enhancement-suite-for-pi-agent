/** Narrow, runtime-checked adapters for host message/entry objects. */

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Safe record view over an opaque host message (empty record for nullish/non-objects). */
export function extractMessageRecord(message: unknown): Record<string, unknown> {
  return asRecord(message) ?? {};
}
