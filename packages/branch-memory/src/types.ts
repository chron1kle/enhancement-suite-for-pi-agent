export const MAX_HANDBOOK_CHARS = 10_000;
export const EXPLORATION_TRAIL_COLD_THRESHOLD = 1_500;
export const ACTIVE_DECISIONS_SECTION = "Active Decisions" as const;
export const LEGACY_ACTIVE_DECISIONS_SECTION = "Active Decisions & Scheduling Overrides" as const;
export const EXPLORATION_TRAIL_SECTION = "Exploration Trail" as const;
export const USER_AMENDED_SECTION = "Amended by user" as const;
export const SCHEDULING_POLICY_SECTION = "Scheduling Policy" as const;

export const HANDBOOK_SECTIONS = [
  "Tacit Conventions",
  ACTIVE_DECISIONS_SECTION,
  EXPLORATION_TRAIL_SECTION,
  "Open / Suspended Questions",
  USER_AMENDED_SECTION,
  SCHEDULING_POLICY_SECTION,
] as const;

export type HandbookSection = (typeof HANDBOOK_SECTIONS)[number];
export type HandbookSectionInput = HandbookSection | typeof LEGACY_ACTIVE_DECISIONS_SECTION;

export type SummaryStatus = "pending" | "complete" | "skipped";

export interface InteractionIndexRecord {
  interactionId: string;
  startEntryId: string;
  endEntryId: string;
  entryIds: string[];
  createdAt: string;
  userIntent: string;
  toolsUsed: string[];
  filesTouched: string[];
  summaryStatus: SummaryStatus;
  shortSummary?: string;
}

export interface InteractionDetailRecord extends InteractionIndexRecord {
  assistantPreview: string;
  summary?: string;
  summarizedAt?: string;
}

export interface CompactedRangeRecord {
  summaryEntryId: string;
  startEntryId: string;
  endEntryId: string;
  entryCount?: number;
  recordedAt: string;
}

export interface StubbedToolResultRecord {
  batchId: string;
  originalEntryId: string;
  label?: string;
  originalTokens: number;
  summaryTokens: number;
  recordedAt: string;
}

export interface MemoryIndexFile {
  version: 1;
  nextSeq: number;
  interactions: InteractionIndexRecord[];
  compactedRanges?: CompactedRangeRecord[];
  stubbedToolResults?: StubbedToolResultRecord[];
}

export interface LeafCommitRecord {
  commitSha: string;
  interactionId?: string;
  updatedAt: string;
}

export interface LeafMapState {
  version: 1;
  leafToCommit: Record<string, LeafCommitRecord>;
  entryAliases: Record<string, string>;
  initialCommitSha?: string;
  lastSessionFile?: string;
}

export interface BranchMemoryPaths {
  sessionFile: string;
  companionDir: string;
  gitDir: string;
  leafMapPath: string;
  handbookPath: string;
  memoryDir: string;
  indexPath: string;
  interactionsDir: string;
}

export interface OrphanCompanionEntry {
  dirName: string;
  dirPath: string;
  expectedSessionFile: string;
  sizeBytes: number;
}

export interface GcReport {
  sessionDir: string;
  preview: boolean;
  orphans: OrphanCompanionEntry[];
  deleted: OrphanCompanionEntry[];
  errors: Array<{ dirPath: string; message: string }>;
}

export interface PendingForkContext {
  sourceSessionFile: string;
  sourceCompanionDir: string;
  forkEntryId: string;
  position: "before" | "at";
  targetLeafId: string | null;
}

export interface BranchMemoryExtensionOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * Explicit capability override for full mode (env.PI_BRANCH_MEMORY_ENABLED takes
   * precedence when set; PI_BRANCH_MEMORY_DISABLED=1 and light mode override both).
   */
  enabled?: boolean;
  /**
   * M10.7 Track 2: lightweight offline-memory-only mode driven by the capability
   * switch PI_BRANCH_MEMORY_LIGHT_MODE (env takes precedence over this option).
   * Registers only memory_query and the read-only SPI; never mounts or writes HANDBOOK.md.
   */
  lightMode?: boolean;
}
