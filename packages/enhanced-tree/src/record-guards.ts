/** Narrow, runtime-checked adapters for parsed JSONL records and host objects. */
import type { SystemMessage } from "@earendil-works/pi-ai";
import type {
  ContextEditEntry,
  CustomEntry,
  FileEntry,
  SessionEntry,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function extractMessageRecord(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? {};
}

function isSessionEntryRecord(value: unknown): value is SessionEntry {
  const record = asRecord(value);
  return (
    record !== undefined &&
    typeof record.type === "string" &&
    typeof record.id === "string"
  );
}

function isSessionHeaderRecord(value: unknown): value is SessionHeader {
  const record = asRecord(value);
  return (
    record !== undefined &&
    record.type === "session" &&
    typeof record.id === "string" &&
    typeof record.timestamp === "string" &&
    typeof record.cwd === "string"
  );
}

function isContextEditEntryRecord(value: unknown): value is ContextEditEntry {
  const record = asRecord(value);
  return (
    record !== undefined &&
    record.type === "context_edit" &&
    typeof record.targetId === "string" &&
    "replacement" in record
  );
}

function isCustomEntryRecord(value: unknown): value is CustomEntry {
  const record = asRecord(value);
  return (
    record !== undefined &&
    record.type === "custom" &&
    typeof record.customType === "string" &&
    typeof record.id === "string"
  );
}

function isSystemMessageRecord(value: unknown): value is SystemMessage {
  const record = asRecord(value);
  return (
    record !== undefined &&
    record.role === "system" &&
    Array.isArray(record.content)
  );
}

function expectRecord<T>(
  value: unknown,
  guard: (candidate: unknown) => candidate is T,
  label: string,
): T {
  if (guard(value)) return value;
  throw new Error(`Expected ${label} record while reading session entry.`);
}

/** Narrow an already-parsed JSONL record to the known session entry union. */
export function asSessionEntry(value: unknown): SessionEntry {
  return expectRecord(value, isSessionEntryRecord, "session entry");
}

export function asFileEntry(value: unknown): FileEntry {
  return expectRecord(value, isSessionEntryRecord, "file entry");
}

export function asSessionHeader(value: unknown): SessionHeader {
  return expectRecord(value, isSessionHeaderRecord, "session header");
}

export function asContextEditEntry(value: unknown): ContextEditEntry {
  return expectRecord(value, isContextEditEntryRecord, "context edit entry");
}

export function asCustomEntry(value: unknown): CustomEntry {
  return expectRecord(value, isCustomEntryRecord, "custom entry");
}

/** Validate the host system-message role before projecting into a SystemMessage. */
export function asSystemMessage(value: unknown): SystemMessage | undefined {
  return isSystemMessageRecord(value) ? value : undefined;
}
