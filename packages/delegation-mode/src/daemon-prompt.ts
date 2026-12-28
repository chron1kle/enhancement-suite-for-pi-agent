/**
 * Daemon three-stage system prompt helpers.
 *
 * Stage 1 is the static constitution in `daemon.md`. Stage 2 (full Tier-1 core axioms) and
 * Stage 3 (Tier-2 prescription-free clue table) are appended dynamically by `before_agent_start`
 * and cached by `${axiomsRevision}|${casesRevision}` so unchanged revisions produce byte-for-byte
 * identical prompt text (KV-cache friendly).
 */
import { getMessages } from "./i18n/index.ts";
import { computeRevision, type CoreAxiom, type MetaCase, type MetaMemoryStore } from "./meta-memory-store.ts";

export const STAGE2_MARKER = "## Stage 2 — Tier-1 核心公理";
export const STAGE3_MARKER = "## Stage 3 — Tier-2 线索表";

/** Render Stage 2: full Tier-1 axioms with Trigger / Anti-Trigger / RootCause / Remediation. */
export function renderStage2Axioms(axioms: readonly CoreAxiom[], revision?: string): string {
  const m = getMessages().daemonPrompt;
  const rev = revision ?? computeRevision(axioms);
  const lines: string[] = [];
  lines.push(`${STAGE2_MARKER}${m.stage2HeaderSuffix(rev.slice(0, 12), axioms.length)}`);
  lines.push("");
  if (axioms.length === 0) {
    lines.push(m.stage2Empty);
    return lines.join("\n");
  }
  for (const axiom of axioms) {
    lines.push(`### [${axiom.id}] ${axiom.title}`);
    lines.push(`- Domain: ${axiom.domain}`);
    lines.push(`- Trigger: ${axiom.trigger}`);
    lines.push(`- Anti-Trigger: ${axiom.antiTrigger}`);
    lines.push(`- Symptom: ${axiom.symptom}`);
    lines.push(`- RootCause: ${axiom.rootCause}`);
    const remediation = axiom.remediation
      .map((step, index) => `${index + 1}. ${step}`)
      .join(" ");
    lines.push(`- Remediation: ${remediation || m.noneYet}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

/**
 * Render Stage 3: Tier-2 prescription-free clue table. Strictly `[id] domain | symptom signature`
 * per line — NO rootCause and NO remediation leak; the daemon must call `getCase(id)` first.
 */
export function renderStage3ClueTable(cases: readonly MetaCase[], revision?: string): string {
  const m = getMessages().daemonPrompt;
  const rev = revision ?? computeRevision(cases);
  const lines: string[] = [];
  lines.push(`${STAGE3_MARKER}${m.stage3HeaderSuffix(rev.slice(0, 12), cases.length)}`);
  lines.push(m.stage3Note);
  lines.push("");
  if (cases.length === 0) {
    lines.push(m.stage3Empty);
    return lines.join("\n");
  }
  for (const item of cases) {
    lines.push(`[${item.id}] ${item.domain} | ${item.symptom} ${item.signature}`);
  }
  return lines.join("\n");
}

/** Assemble Stage 2 + Stage 3 and cache by `${axiomsRevision}|${casesRevision}`. */
export class DaemonPromptAssembler {
  private readonly store: MetaMemoryStore;
  private cachedKey = "";
  private cachedText = "";

  constructor(store: MetaMemoryStore) {
    this.store = store;
  }

  /** Current cache key (`${axiomsRevision}|${casesRevision}`) for diagnostics/tests. */
  getCacheKey(): string {
    const axioms = this.store.listAxioms();
    const cases = this.store.listCases();
    return `${computeRevision(axioms)}|${computeRevision(cases)}`;
  }

  /** Byte-identical output while revisions are unchanged (KV-cache preservation). */
  build(): string {
    const axioms = this.store.listAxioms();
    const cases = this.store.listCases();
    const axiomsRevision = computeRevision(axioms);
    const casesRevision = computeRevision(cases);
    const key = `${axiomsRevision}|${casesRevision}`;
    if (key === this.cachedKey) return this.cachedText;
    const stage2 = renderStage2Axioms(axioms, axiomsRevision);
    const stage3 = renderStage3ClueTable(cases, casesRevision);
    const text = `${stage2}\n\n${stage3}`;
    this.cachedKey = key;
    this.cachedText = text;
    return text;
  }
}

/** Extract all `[C<digits>]` citations from an advisory message, normalized to `C<n>`. */
export function extractCaseCitations(message: string): string[] {
  const out: string[] = [];
  const pattern = /\[C(\d+)\]/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(message)) !== null) {
    const id = `C${Number(match[1])}`;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export interface AdvisorySteerGuardEvent {
  toolName?: string;
  input?: Record<string, unknown>;
}

export interface AdvisorySteerGuardResult {
  block: true;
  reason: string;
}

/**
 * Anti-out-of-context guard for `advisory_steer`: citing `[C<n>]` without first fetching the
 * case via `getCase` is soft-rejected once; the retry is allowed (so the daemon is never hard
 * blocked forever) and a successful `getCase` unlocks the citation immediately.
 */
export function createAdvisorySteerGuard(meta: {
  getReadCaseIds(): ReadonlySet<string>;
}): (event: AdvisorySteerGuardEvent | undefined) => AdvisorySteerGuardResult | undefined {
  const softRejected = new Set<string>();
  return (event) => {
    if (!event || event.toolName !== "advisory_steer") return undefined;
    const input = event.input ?? {};
    const message = typeof input.message === "string" ? input.message : "";
    if (!message) return undefined;
    const citations = extractCaseCitations(message);
    if (citations.length === 0) return undefined;
    const read = meta.getReadCaseIds();
    for (const id of citations) {
      if (read.has(id)) continue;
      if (softRejected.has(id)) continue;
      softRejected.add(id);
      return {
        block: true,
        reason: getMessages().daemonPrompt.advisoryGuardReason(id),
      };
    }
    return undefined;
  };
}
