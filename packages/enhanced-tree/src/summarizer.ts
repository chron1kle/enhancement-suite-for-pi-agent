import { uuidv7, type Api, type Model } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { RangeCompactionSummary, SnappedRangeSuccess } from "./types.ts";

const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n`;
const COMPACTION_SUMMARY_SUFFIX = `\n</summary>`;
const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:\n\n<summary>\n`;
const BRANCH_SUMMARY_SUFFIX = `</summary>`;

function formatBashTruncationNote(msg: { fullOutputPath?: string; fullOutputError?: string }): string {
  if (msg.fullOutputPath) {
    return `Output truncated. Full output: ${msg.fullOutputPath}`;
  }
  if (msg.fullOutputError) {
    return `Output truncated. Could not save the full output: ${msg.fullOutputError}`;
  }
  return "Output truncated";
}

export const DEFAULT_MAX_TOOL_CALL_ARGS_CHARS = 4_000;
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 2_000;
export const DEFAULT_MAX_MESSAGE_TEXT_CHARS = 16_000;
export const DEFAULT_MAX_TOTAL_SERIALIZED_CHARS = 200_000;

export interface SummarizationBudgetOptions {
  maxToolCallArgsChars?: number;
  maxToolResultChars?: number;
  maxMessageTextChars?: number;
  maxTotalChars?: number;
}

const RANGE_SUMMARIZATION_SYSTEM_PROMPT =
  "You are a precise technical conversation summarizer. Summarize only the provided middle conversation segment accurately without continuing the dialogue or calling any tools.";

const RANGE_SUMMARIZATION_INSTRUCTIONS = `The conversation segment above is an intermediate slice from an ongoing session.
Earlier setup/premises BEFORE this slice and recent active turns AFTER this slice are already preserved verbatim in the session.

Summarize ONLY what happened inside this intermediate slice so that the preserved earlier premises and preserved later work connect seamlessly.

Use this exact Markdown structure:

## Goal & Scope of This Segment
[What this intermediate segment explored, built, or investigated]

## Key Findings & Decisions
- **[Topic / Decision]**: [Verified fact, conclusion, or rationale]

## Completed Changes & Commands
- [x] [Files modified, commands executed, or artifacts produced]

## Discarded / Superseded Attempts
- [Dead ends or resolved issues that do not need to be repeated]

## Handoff Context for Later Turns
- [Exact file paths, identifiers, constraints, or data needed by subsequent turns]

Keep each section concise and dense. Preserve exact file paths, function names, identifiers, and verified outcomes.`;

export interface SummarizeRangeOptions {
  model: Model<Api>;
  modelRegistry: ModelRegistry;
  customInstructions?: string;
  signal?: AbortSignal;
  budget?: SummarizationBudgetOptions;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slice a prefix of at most `maxCodeUnits` UTF-16 code units without splitting surrogate pairs
 * or leaving trailing boundary lone surrogates (high or unpaired low).
 */
export function safeSlicePrefix(text: string, maxCodeUnits: number): string {
  if (!Number.isFinite(maxCodeUnits) || maxCodeUnits <= 0 || text.length === 0) {
    return "";
  }
  let end = Math.min(Math.floor(maxCodeUnits), text.length);
  while (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (isHighSurrogate(last)) {
      end--;
    } else if (isLowSurrogate(last)) {
      if (end >= 2 && isHighSurrogate(text.charCodeAt(end - 2))) {
        break;
      }
      end--;
    } else {
      break;
    }
  }
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Slice a suffix of at most `maxCodeUnits` UTF-16 code units without splitting surrogate pairs
 * or leaving leading boundary lone surrogates (low or unpaired high).
 */
export function safeSliceSuffix(text: string, maxCodeUnits: number): string {
  if (!Number.isFinite(maxCodeUnits) || maxCodeUnits <= 0 || text.length === 0) {
    return "";
  }
  const clamped = Math.floor(maxCodeUnits);
  let start = Math.max(0, text.length - clamped);
  while (start < text.length) {
    const first = text.charCodeAt(start);
    if (isLowSurrogate(first)) {
      start++;
    } else if (isHighSurrogate(first)) {
      if (start + 1 < text.length && isLowSurrogate(text.charCodeAt(start + 1))) {
        break;
      }
      start++;
    } else {
      break;
    }
  }
  return start === 0 ? text : text.slice(start);
}

function truncateToCharBudget(text: string, maxChars: number, totalOriginalLength?: number): string {
  const actualTotal = totalOriginalLength ?? text.length;
  if (maxChars <= 0) return "";
  if (text.length <= maxChars && actualTotal <= maxChars) {
    return text;
  }
  const omitted = Math.max(1, actualTotal - maxChars);
  const fullMarker = `\n\n[... ${omitted.toLocaleString()} more characters truncated]`;
  if (maxChars > fullMarker.length + 16) {
    const initialKeep = Math.max(0, maxChars - fullMarker.length);
    const safeHead = safeSlicePrefix(text, initialKeep);
    const realOmitted = Math.max(1, actualTotal - safeHead.length);
    const adjustedMarker = `\n\n[... ${realOmitted.toLocaleString()} more characters truncated]`;
    if (safeHead.length + adjustedMarker.length <= maxChars) {
      return `${safeHead}${adjustedMarker}`;
    }
    const finalKeep = Math.max(0, maxChars - adjustedMarker.length);
    const finalHead = safeSlicePrefix(text, finalKeep);
    const finalOmitted = Math.max(1, actualTotal - finalHead.length);
    const finalMarker = `\n\n[... ${finalOmitted.toLocaleString()} more characters truncated]`;
    if (finalHead.length + finalMarker.length <= maxChars) {
      return `${finalHead}${finalMarker}`;
    }
    return safeSlicePrefix(`${finalHead}${finalMarker}`, maxChars);
  }
  const shortMarker = "...[truncated]";
  if (maxChars > shortMarker.length) {
    return `${safeSlicePrefix(text, maxChars - shortMarker.length)}${shortMarker}`;
  }
  return safeSlicePrefix(text, maxChars);
}

function extractBoundedContentText(
  content: unknown,
  maxChars: number,
): { text: string; totalLength: number } {
  if (typeof content === "string") {
    return {
      text: content.length <= maxChars ? content : safeSlicePrefix(content, maxChars),
      totalLength: content.length,
    };
  }
  if (!Array.isArray(content)) {
    return { text: "", totalLength: 0 };
  }
  let collected = "";
  let totalLength = 0;
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      (block as { type?: unknown }).type === "text"
    ) {
      const text = (block as { text?: unknown }).text;
      if (typeof text !== "string" || text.length === 0) continue;
      if (totalLength > 0) {
        totalLength += 1;
        if (collected.length < maxChars) {
          collected += "\n";
        }
      }
      totalLength += text.length;
      const remaining = maxChars - collected.length;
      if (remaining > 0) {
        collected += text.length <= remaining ? text : safeSlicePrefix(text, remaining);
      }
    }
  }
  return { text: collected, totalLength };
}

function serializeBoundedJsonValue(
  value: unknown,
  budget: number,
  seen: WeakSet<object>,
): { text: string; truncated: boolean } {
  if (budget <= 0) return { text: "", truncated: true };
  if (value === null) return { text: "null", truncated: false };
  if (typeof value === "boolean" || typeof value === "number") {
    const s = String(value);
    return s.length <= budget
      ? { text: s, truncated: false }
      : { text: safeSlicePrefix(s, budget), truncated: true };
  }
  if (typeof value === "string") {
    if (value.length <= budget) {
      const json = JSON.stringify(value);
      if (json.length <= budget) return { text: json, truncated: false };
    }
    const suffix = `...[truncated ${value.length} chars]`;
    const sliceCap = Math.max(0, Math.min(value.length, budget - suffix.length - 4));
    const jsonSlice = JSON.stringify(`${safeSlicePrefix(value, sliceCap)}${suffix}`);
    return {
      text: jsonSlice.length <= budget ? jsonSlice : safeSlicePrefix(jsonSlice, budget),
      truncated: true,
    };
  }
  if (typeof value !== "object") {
    return { text: safeSlicePrefix(JSON.stringify(String(value)), budget), truncated: false };
  }
  if (seen.has(value)) {
    return { text: '"[Circular]"', truncated: false };
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let out = "[";
      let truncated = false;
      for (let i = 0; i < value.length; i++) {
        const prefix = i === 0 ? "" : ",";
        const remaining = budget - out.length - prefix.length - 1;
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        const elem = serializeBoundedJsonValue(value[i], remaining, seen);
        out += prefix + elem.text;
        if (elem.truncated || out.length >= budget - 1) {
          truncated = elem.truncated || i < value.length - 1;
          break;
        }
      }
      out += truncated ? ",...]" : "]";
      return { text: safeSlicePrefix(out, budget), truncated };
    }

    const entries = Object.entries(value as Record<string, unknown>);
    let out = "{";
    let wrote = false;
    let truncated = false;
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]!;
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      const prefix = wrote ? "," : "";
      const keyJson = JSON.stringify(k);
      const remaining = budget - out.length - prefix.length - keyJson.length - 2;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const valRes = serializeBoundedJsonValue(v, remaining, seen);
      out += `${prefix}${keyJson}:${valRes.text}`;
      wrote = true;
      if (valRes.truncated || out.length >= budget - 1) {
        truncated = valRes.truncated || i < entries.length - 1;
        break;
      }
    }
    out += truncated ? ",...}" : "}";
    return { text: safeSlicePrefix(out, budget), truncated };
  } finally {
    seen.delete(value);
  }
}

function serializeToolCallArgsBounded(args: unknown, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    const res = serializeBoundedJsonValue(args, maxChars, new WeakSet());
    return res.text.length <= maxChars ? res.text : truncateToCharBudget(res.text, maxChars);
  }

  const entries = Object.entries(args as Record<string, unknown>);
  let out = "";
  let truncated = false;
  for (let i = 0; i < entries.length; i++) {
    const [k, v] = entries[i]!;
    if (v === undefined) continue;
    const prefix = out.length > 0 ? ", " : "";
    const keyPart = `${k}=`;
    const remaining = maxChars - out.length - prefix.length - keyPart.length;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const valRes = serializeBoundedJsonValue(v, remaining, new WeakSet());
    out += `${prefix}${keyPart}${valRes.text}`;
    if (valRes.truncated || out.length >= maxChars) {
      truncated = valRes.truncated || i < entries.length - 1;
      break;
    }
  }

  if (!truncated && out.length <= maxChars) {
    return out;
  }
  const suffix = "...[args truncated]";
  if (out.length <= maxChars && !truncated) return out;
  if (maxChars > suffix.length + 4) {
    const trimmed = safeSlicePrefix(out, maxChars - suffix.length);
    return `${trimmed}${suffix}`;
  }
  return safeSlicePrefix(out, maxChars);
}

function formatBoundedBashExecution(
  msg: Extract<AgentMessage, { role: "bashExecution" }>,
  maxChars: number,
): string {
  const cmdBudget = Math.min(2000, Math.max(64, Math.floor(maxChars * 0.25)));
  const cmd =
    msg.command.length <= cmdBudget
      ? msg.command
      : `${safeSlicePrefix(msg.command, cmdBudget)}...[truncated]`;
  let text = `Ran \`${cmd}\`\n`;
  if (msg.output) {
    const outBudget = Math.max(64, maxChars - text.length - 128);
    const outBody =
      msg.output.length <= outBudget
        ? msg.output
        : truncateToCharBudget(safeSlicePrefix(msg.output, outBudget), outBudget, msg.output.length);
    text += `\`\`\`\n${outBody}\n\`\`\``;
  } else {
    text += "(no output)";
  }
  if (msg.cancelled) {
    text += "\n\n(command cancelled)";
  } else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
    text += `\n\nCommand exited with code ${msg.exitCode}`;
  }
  if (msg.truncated) {
    text += `\n\n[${formatBashTruncationNote(msg)}]`;
  }
  return truncateToCharBudget(text, maxChars);
}

function serializeSingleMessageSegments(
  msg: AgentMessage,
  maxMessageTextChars: number,
  maxToolCallArgsChars: number,
  maxToolResultChars: number,
): string[] {
  switch (msg.role) {
    case "bashExecution": {
      if (msg.excludeFromContext) return [];
      const text = formatBoundedBashExecution(msg, maxMessageTextChars);
      return text ? [truncateToCharBudget(`[User]: ${text}`, maxMessageTextChars)] : [];
    }
    case "custom": {
      const { text, totalLength } = extractBoundedContentText(msg.content, maxMessageTextChars);
      if (!text) return [];
      const body = truncateToCharBudget(text, maxMessageTextChars, totalLength);
      return [truncateToCharBudget(`[User]: ${body}`, maxMessageTextChars)];
    }
    case "branchSummary": {
      const bodyBudget = Math.max(
        64,
        maxMessageTextChars - BRANCH_SUMMARY_PREFIX.length - BRANCH_SUMMARY_SUFFIX.length - 16,
      );
      const summary = truncateToCharBudget(
        safeSlicePrefix(msg.summary, bodyBudget),
        bodyBudget,
        msg.summary.length,
      );
      return [
        truncateToCharBudget(
          `[User]: ${BRANCH_SUMMARY_PREFIX}${summary}${BRANCH_SUMMARY_SUFFIX}`,
          maxMessageTextChars,
        ),
      ];
    }
    case "compactionSummary": {
      const bodyBudget = Math.max(
        64,
        maxMessageTextChars - COMPACTION_SUMMARY_PREFIX.length - COMPACTION_SUMMARY_SUFFIX.length - 16,
      );
      const summary = truncateToCharBudget(
        safeSlicePrefix(msg.summary, bodyBudget),
        bodyBudget,
        msg.summary.length,
      );
      return [
        truncateToCharBudget(
          `[User]: ${COMPACTION_SUMMARY_PREFIX}${summary}${COMPACTION_SUMMARY_SUFFIX}`,
          maxMessageTextChars,
        ),
      ];
    }
    case "user": {
      const { text, totalLength } = extractBoundedContentText(msg.content, maxMessageTextChars);
      if (!text) return [];
      const body = truncateToCharBudget(text, maxMessageTextChars, totalLength);
      return [truncateToCharBudget(`[User]: ${body}`, maxMessageTextChars)];
    }
    case "assistant": {
      const out: string[] = [];
      const { text, totalLength } = extractBoundedContentText(msg.content, maxMessageTextChars);
      const hasTextBlock =
        Array.isArray(msg.content) &&
        msg.content.some(
          (block) =>
            typeof block === "object" &&
            block !== null &&
            "type" in block &&
            (block as { type?: unknown }).type === "text",
        );
      if (hasTextBlock) {
        const body = truncateToCharBudget(text, maxMessageTextChars, totalLength);
        out.push(truncateToCharBudget(`[Assistant]: ${body}`, maxMessageTextChars));
      }
      if (Array.isArray(msg.content)) {
        const toolCalls: string[] = [];
        let accLen = 0;
        for (const block of msg.content) {
          if (
            typeof block === "object" &&
            block !== null &&
            "type" in block &&
            (block as { type?: unknown }).type === "toolCall"
          ) {
            const tc = block as { name?: unknown; arguments?: unknown };
            const name = typeof tc.name === "string" ? tc.name : "tool";
            const argsCap = Math.min(maxToolCallArgsChars, Math.max(64, maxMessageTextChars - accLen));
            const argsStr = serializeToolCallArgsBounded(tc.arguments, argsCap);
            const callStr = `${name}(${argsStr})`;
            toolCalls.push(callStr);
            accLen += callStr.length + 2;
            if (accLen >= maxMessageTextChars) {
              break;
            }
          }
        }
        if (toolCalls.length > 0) {
          out.push(
            truncateToCharBudget(
              `[Assistant tool calls]: ${toolCalls.join("; ")}`,
              maxMessageTextChars,
            ),
          );
        }
      }
      return out;
    }
    case "toolResult": {
      const { text, totalLength } = extractBoundedContentText(msg.content, maxToolResultChars);
      if (!text) return [];
      const body = truncateToCharBudget(text, maxToolResultChars, totalLength);
      return [truncateToCharBudget(`[Tool result]: ${body}`, maxToolResultChars)];
    }
    default:
      return [];
  }
}

/**
 * Serialize selected range messages for LLM summarization with strict per-item and global
 * character budgets so giant toolCall arguments, toolResults, or verbose turns never cause
 * multi-hundred-MB string allocations.
 */
export function serializeRangeMessagesWithBudget(
  messages: readonly AgentMessage[],
  budget?: SummarizationBudgetOptions,
): string {
  const maxToolCallArgsChars = Math.max(
    64,
    budget?.maxToolCallArgsChars ?? DEFAULT_MAX_TOOL_CALL_ARGS_CHARS,
  );
  const maxToolResultChars = Math.max(
    64,
    budget?.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS,
  );
  const maxMessageTextChars = Math.max(
    128,
    budget?.maxMessageTextChars ?? DEFAULT_MAX_MESSAGE_TEXT_CHARS,
  );
  const maxTotalChars = Math.max(
    1,
    budget?.maxTotalChars ?? DEFAULT_MAX_TOTAL_SERIALIZED_CHARS,
  );

  // Pass 1 (head scan): serialize from start, stopping immediately once cumulative chars exceed maxTotalChars
  const headParts: Array<{ msgIndex: number; text: string }> = [];
  let headChars = 0;
  let exceeded = false;

  for (let i = 0; i < messages.length; i++) {
    const segs = serializeSingleMessageSegments(
      messages[i]!,
      maxMessageTextChars,
      maxToolCallArgsChars,
      maxToolResultChars,
    );
    for (const seg of segs) {
      const sepLen = headParts.length > 0 ? 2 : 0;
      if (headChars + sepLen + seg.length > maxTotalChars) {
        exceeded = true;
        break;
      }
      headParts.push({ msgIndex: i, text: seg });
      headChars += sepLen + seg.length;
    }
    if (exceeded) break;
  }

  if (!exceeded) {
    return headParts.map((p) => p.text).join("\n\n");
  }

  // Budget exceeded: preserve head + tail segments within maxTotalChars and attach a clear truncation notice
  const estimatedNoticeMaxLen = 180;
  if (maxTotalChars <= estimatedNoticeMaxLen + 32) {
    const firstPart =
      headParts[0]?.text ??
      serializeSingleMessageSegments(
        messages[0]!,
        maxMessageTextChars,
        maxToolCallArgsChars,
        maxToolResultChars,
      )[0] ??
      "";
    const notice = `\n\n[... truncated at ${maxTotalChars} char budget]`;
    if (maxTotalChars > notice.length + 10) {
      return `${safeSlicePrefix(firstPart, maxTotalChars - notice.length)}${notice}`;
    }
    return safeSlicePrefix(firstPart, maxTotalChars);
  }

  const usableBudget = maxTotalChars - estimatedNoticeMaxLen;
  const headBudget = Math.floor(usableBudget * 0.4);
  const keptHead: Array<{ msgIndex: number; text: string }> = [];
  let keptHeadChars = 0;

  for (const part of headParts) {
    const sep = keptHead.length > 0 ? 2 : 0;
    if (keptHeadChars + sep + part.text.length > headBudget) {
      break;
    }
    keptHead.push(part);
    keptHeadChars += sep + part.text.length;
  }

  const lastHeadMsgIndex =
    keptHead.length > 0 ? keptHead[keptHead.length - 1]!.msgIndex : -1;

  // Tail scan backwards from the end, never scanning already-kept head indices
  const tailBudget = Math.max(0, usableBudget - keptHeadChars);
  const keptTailReversed: Array<{ msgIndex: number; text: string }> = [];
  let keptTailChars = 0;

  for (let i = messages.length - 1; i > lastHeadMsgIndex; i--) {
    const segs = serializeSingleMessageSegments(
      messages[i]!,
      maxMessageTextChars,
      maxToolCallArgsChars,
      maxToolResultChars,
    );
    let stopTail = false;
    for (let s = segs.length - 1; s >= 0; s--) {
      const seg = segs[s]!;
      const sep = keptTailReversed.length > 0 ? 2 : 0;
      if (keptTailChars + sep + seg.length > tailBudget) {
        stopTail = true;
        break;
      }
      keptTailReversed.push({ msgIndex: i, text: seg });
      keptTailChars += sep + seg.length;
    }
    if (stopTail) break;
  }

  const keptTail = keptTailReversed.reverse();
  const firstTailMsgIndex =
    keptTail.length > 0 ? keptTail[0]!.msgIndex : messages.length;
  const omittedCount = Math.max(1, firstTailMsgIndex - lastHeadMsgIndex - 1);

  const truncationNotice =
    `[... conversation truncated at ${maxTotalChars.toLocaleString()} character budget: ` +
    `omitted ${omittedCount} intermediate message(s) ...]`;

  const combinedParts = [
    ...keptHead.map((p) => p.text),
    truncationNotice,
    ...keptTail.map((p) => p.text),
  ];

  // Fallback if individual messages exceeded both headBudget and tailBudget individually
  if (keptHead.length === 0 && keptTail.length === 0) {
    const firstSeg =
      headParts[0]?.text ??
      serializeSingleMessageSegments(
        messages[0]!,
        maxMessageTextChars,
        maxToolCallArgsChars,
        maxToolResultChars,
      )[0] ??
      "";
    const lastSegs =
      messages.length > 1
        ? serializeSingleMessageSegments(
            messages[messages.length - 1]!,
            maxMessageTextChars,
            maxToolCallArgsChars,
            maxToolResultChars,
          )
        : [];
    const lastSeg = lastSegs.length > 0 ? lastSegs[lastSegs.length - 1]! : "";
    const room = Math.max(0, maxTotalChars - truncationNotice.length - 2);
    if (lastSeg && room >= 32) {
      const tailRoom = Math.max(16, Math.floor((room - 2) * 0.6));
      const headRoom = Math.max(0, room - 2 - tailRoom);
      const headSlice = safeSlicePrefix(firstSeg, headRoom);
      const tailSlice = safeSliceSuffix(lastSeg, tailRoom);
      const parts = [
        ...(headSlice ? [headSlice] : []),
        truncationNotice,
        ...(tailSlice ? [tailSlice] : []),
      ];
      return safeSlicePrefix(parts.join("\n\n"), maxTotalChars);
    }
    const result = room > 0 ? `${safeSlicePrefix(firstSeg, room)}\n\n${truncationNotice}` : truncationNotice;
    return safeSlicePrefix(result, maxTotalChars);
  }

  const joined = combinedParts.join("\n\n");
  if (joined.length <= maxTotalChars) {
    return joined;
  }

  // Trim tail/head cleanly if notice length varied slightly
  if (keptTail.length > 0) {
    while (combinedParts.length > 2 && combinedParts.join("\n\n").length > maxTotalChars) {
      combinedParts.pop();
    }
  }
  const finalText = combinedParts.join("\n\n");
  if (finalText.length <= maxTotalChars) {
    return finalText;
  }
  const avail = Math.max(0, maxTotalChars - truncationNotice.length - 2);
  if (keptHead.length === 0 && keptTail.length > 0) {
    const tailSlice = safeSliceSuffix(keptTail[keptTail.length - 1]!.text, avail);
    return tailSlice ? `${truncationNotice}\n\n${tailSlice}` : safeSlicePrefix(truncationNotice, maxTotalChars);
  }
  const headText = keptHead.map((p) => p.text).join("\n\n");
  const safeHead = safeSlicePrefix(headText, avail);
  return safeHead
    ? `${safeHead}\n\n${truncationNotice}`
    : safeSlicePrefix(truncationNotice, maxTotalChars);
}

export async function summarizeSelectedRange(
  range: SnappedRangeSuccess,
  options: SummarizeRangeOptions,
): Promise<RangeCompactionSummary> {
  const { model, modelRegistry, customInstructions, signal, budget } = options;

  const conversationText = serializeRangeMessagesWithBudget(range.messagesToSummarize, budget);

  let instructions = RANGE_SUMMARIZATION_INSTRUCTIONS;
  if (customInstructions?.trim()) {
    instructions += `\n\nAdditional user instructions (prioritize these):\n${customInstructions.trim()}`;
  }

  const promptText = `<conversation>\n${conversationText}\n</conversation>\n\n${instructions}`;

  const resolvedMaxTokens =
    typeof model.maxTokens === "number" &&
    Number.isFinite(model.maxTokens) &&
    model.maxTokens > 0
      ? model.maxTokens
      : undefined;

  const response = await modelRegistry.complete(
    model,
    {
      systemPrompt: RANGE_SUMMARIZATION_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: promptText }],
          timestamp: Date.now(),
        },
      ],
    },
    {
      ...(resolvedMaxTokens !== undefined ? { maxTokens: resolvedMaxTokens } : {}),
      signal,
      cacheRetention: "none",
      sessionId: uuidv7(),
    },
  );

  if (response.stopReason === "aborted" || signal?.aborted) {
    throw new Error("Range summarization cancelled");
  }
  if (response.stopReason === "error") {
    throw new Error(`Range summarization failed: ${response.errorMessage || "Unknown provider error"}`);
  }
  if (response.stopReason === "length") {
    const outputTokens =
      typeof response.usage?.output === "number" && Number.isFinite(response.usage.output)
        ? response.usage.output
        : "unknown";
    throw new Error(
      `Range summarization hit the output token limit and is incomplete (model=${model.id}, maxTokens=${resolvedMaxTokens ?? "default"}, outputTokens=${outputTokens})`,
    );
  }
  if (response.content.some((block) => block.type === "toolCall")) {
    throw new Error("Range summarization unexpectedly attempted to call a tool");
  }

  const summary = response.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();

  if (!summary) {
    throw new Error("Range summarization returned empty text");
  }

  return {
    summary,
    usage: response.usage,
    readFiles: range.readFiles,
    modifiedFiles: range.modifiedFiles,
  };
}
