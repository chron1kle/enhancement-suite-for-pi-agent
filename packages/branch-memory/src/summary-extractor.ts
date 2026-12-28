import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isIgnoredUiNoticeMessage } from "./ui-notices.ts";

const CLOSED_SUMMARY_TAG_RE = /<interaction_summary(?:\s+[^>]*)?>[\s\S]*?<\/interaction_summary>/gi;
const UNCLOSED_SUMMARY_TAG_TAIL_RE = /<interaction_summary(?=\s|>|$)[\s\S]*$/i;
const OPENING_TAG_NAME = "<interaction_summary";

export interface ExtractedInteractionSummary {
  interactionId?: string;
  summary: string;
}

export interface MessageStripResult {
  extracted?: ExtractedInteractionSummary;
  cleanedMessage?: AgentMessage;
  stripped: boolean;
}

/**
 * Pure display transformer for `registerMarkdownTransformer({ messageTypes: ["assistant"] })`.
 * - Always strips closed `<interaction_summary ...>...</interaction_summary>` blocks.
 * - While `isStreaming` is true, also suppresses unclosed tail tags and partial `<interaction_summary`
 *   opening prefixes so the terminal never flickers mid-stream.
 */
export function stripInteractionSummaryForDisplay(text: string, isStreaming: boolean): string {
  if (!text) return text;

  let changed = false;
  let result = text.replace(CLOSED_SUMMARY_TAG_RE, () => {
    changed = true;
    return "";
  });

  if (isStreaming) {
    result = result.replace(UNCLOSED_SUMMARY_TAG_TAIL_RE, () => {
      changed = true;
      return "";
    });

    const lastLt = result.lastIndexOf("<");
    if (lastLt !== -1) {
      const tail = result.slice(lastLt);
      if (
        tail.length > 0 &&
        tail.length <= OPENING_TAG_NAME.length &&
        OPENING_TAG_NAME.startsWith(tail.toLowerCase())
      ) {
        result = result.slice(0, lastLt);
        changed = true;
      }
    }
  }

  if (!changed) {
    return text;
  }

  return result.replace(/\n{3,}/g, "\n\n").trimEnd();
}

function parseInteractionIdFromAttrs(attrs: string | undefined): string | undefined {
  if (!attrs) return undefined;
  const match = attrs.match(/\bid\s*=\s*["']?([^"'\s>]+)["']?/i);
  const id = match?.[1]?.trim();
  return id || undefined;
}

function stripTagsFromBlockText(text: string): {
  cleaned: string;
  matches: ExtractedInteractionSummary[];
} {
  const matches: ExtractedInteractionSummary[] = [];
  const tagRe = /<interaction_summary(?:\s+([^>]*))?>([\s\S]*?)<\/interaction_summary>/gi;
  let found = false;

  const replaced = text.replace(tagRe, (_full, attrs: string | undefined, body: string) => {
    found = true;
    const summary = body.trim();
    const interactionId = parseInteractionIdFromAttrs(attrs);
    if (summary.length > 0) {
      matches.push({ interactionId, summary });
    }
    return "";
  });

  if (!found) {
    return { cleaned: text, matches };
  }

  const normalized = replaced.replace(/\n{3,}/g, "\n\n").trimEnd();
  const cleaned = normalized.trim().length === 0 ? "" : normalized;
  return { cleaned, matches };
}

/**
 * Extract `<interaction_summary>` metadata and strip the tag cleanly from an assistant message
 * before SessionManager persists it, while guaranteeing `content` is never emptied to `[]`.
 */
export function extractAndStripInteractionSummary(message: AgentMessage): MessageStripResult {
  if (isIgnoredUiNoticeMessage(message)) return { stripped: false };
  if (message.role !== "assistant" || !Array.isArray(message.content)) {
    return { stripped: false };
  }

  const assistantMsg = message as AssistantMessage;
  const allMatches: ExtractedInteractionSummary[] = [];
  const newContent: AssistantMessage["content"] = [];
  let anyTagMatched = false;

  for (const block of assistantMsg.content) {
    if (block.type !== "text") {
      newContent.push(block);
      continue;
    }

    const { cleaned, matches } = stripTagsFromBlockText(block.text);
    if (cleaned === block.text && matches.length === 0 && !/<interaction_summary(?:\s|>)/i.test(block.text)) {
      newContent.push(block);
      continue;
    }

    anyTagMatched = true;
    allMatches.push(...matches);

    if (cleaned.length > 0) {
      newContent.push({ ...block, text: cleaned });
    }
  }

  if (!anyTagMatched) {
    return { stripped: false };
  }

  // Prevent empty content: [] which breaks upstream LLM provider APIs.
  if (newContent.length === 0) {
    newContent.push({ type: "text", text: " " });
  }

  const extracted = allMatches.length > 0 ? allMatches[allMatches.length - 1] : undefined;
  const cleanedMessage: AssistantMessage = {
    ...assistantMsg,
    content: newContent,
  };

  return {
    extracted,
    cleanedMessage,
    stripped: true,
  };
}
