import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { RpcClientLike } from "./runtime-adapter.ts";

/**
 * Centralized structural type guards for Pi host objects (`pi`, `ctx`,
 * `sessionManager`, `tui`, `RpcClient`). Host objects are duck-typed at runtime
 * so optional capabilities across host versions are probed safely without
 * unchecked `as unknown as` casts scattered across the kernel.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export interface HostThinkingLevelApi {
  getThinkingLevel?: () => string;
  setThinkingLevel?: (level: string) => void;
}

export function asHostThinkingLevelApi(pi: unknown): HostThinkingLevelApi | undefined {
  if (!isRecord(pi)) return undefined;
  if (pi.getThinkingLevel !== undefined && typeof pi.getThinkingLevel !== "function") return undefined;
  if (pi.setThinkingLevel !== undefined && typeof pi.setThinkingLevel !== "function") return undefined;
  return pi as HostThinkingLevelApi;
}

/** Read the host's thinking level when the installed Pi version exposes it. */
export function readHostThinkingLevel(pi: unknown): string | undefined {
  const api = asHostThinkingLevelApi(pi);
  try {
    return api?.getThinkingLevel?.();
  } catch {
    return undefined;
  }
}

export interface HostModelApi {
  setModel?: (model: unknown) => Promise<boolean> | boolean;
  setThinkingLevel?: (level: string) => void;
  getThinkingLevel?: () => string;
}

export function asHostModelApi(pi: unknown): HostModelApi | undefined {
  if (!isRecord(pi)) return undefined;
  if (pi.setModel !== undefined && typeof pi.setModel !== "function") return undefined;
  if (pi.setThinkingLevel !== undefined && typeof pi.setThinkingLevel !== "function") return undefined;
  return pi as HostModelApi;
}

export interface SessionManagerLike {
  getSessionId?: () => string;
  getSessionFile?: () => string | undefined;
}

export function asSessionManagerLike(value: unknown): SessionManagerLike | undefined {
  if (!isRecord(value)) return undefined;
  if (value.getSessionId !== undefined && typeof value.getSessionId !== "function") return undefined;
  if (value.getSessionFile !== undefined && typeof value.getSessionFile !== "function") return undefined;
  return value as SessionManagerLike;
}

export interface TuiTerminalInfo {
  terminal?: { rows?: number };
  terminalHeight?: number;
  getSize?: () => { rows?: number; height?: number };
}

export function asTuiTerminalInfo(tui: unknown): TuiTerminalInfo | undefined {
  if (!isRecord(tui)) return undefined;
  return tui as TuiTerminalInfo;
}

export interface TuiLayoutInternals {
  layoutRoot?: unknown;
  children?: unknown[];
}

export function asTuiLayoutInternals(tui: unknown): TuiLayoutInternals | undefined {
  if (!isRecord(tui)) return undefined;
  if (tui.layoutRoot !== undefined && !isRecord(tui.layoutRoot) && !Array.isArray(tui.layoutRoot)) {
    return undefined;
  }
  if (tui.children !== undefined && !Array.isArray(tui.children)) return undefined;
  return tui as TuiLayoutInternals;
}

export interface RpcClientProcessHandle {
  process?: {
    stdin?: NodeJS.WritableStream & { destroyed?: boolean };
    pid?: number;
  };
}

export function asRpcClientProcessHandle(client: unknown): RpcClientProcessHandle | undefined {
  if (!isRecord(client)) return undefined;
  const proc = client.process;
  if (proc === undefined || proc === null || !isRecord(proc)) return undefined;
  return client as RpcClientProcessHandle;
}

export interface TerminalStreamLike {
  isPaused?: () => boolean;
  pause?: () => void;
  listenerCount?: (event: string) => number;
  write?: (chunk: string) => void;
}

export function asTerminalStreamLike(stream: unknown): TerminalStreamLike | undefined {
  if (!isRecord(stream)) return undefined;
  return stream as TerminalStreamLike;
}

export interface TerminalInputEmitterLike {
  on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  removeListener?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  off?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
}

export interface OutputWriterLike {
  write(data: string): unknown;
  isTTY?: boolean;
}

export function asTerminalInputEmitter(stream: unknown): TerminalInputEmitterLike | undefined {
  if (!isRecord(stream) || typeof stream.on !== "function") return undefined;
  return stream as unknown as TerminalInputEmitterLike;
}

export function asOutputWriter(stream: unknown): OutputWriterLike | undefined {
  if (!isRecord(stream) || typeof stream.write !== "function") return undefined;
  return stream as unknown as OutputWriterLike;
}

export interface HostEventLike {
  type?: string;
  modelId?: string;
  [key: string]: unknown;
}

export function asHostEventLike(event: unknown): HostEventLike | undefined {
  if (!isRecord(event)) return undefined;
  return event as HostEventLike;
}

/** Narrow a Pi host `RpcClient` to the kernel's structural `RpcClientLike` contract. */
export function asRpcClientLike(client: RpcClient): RpcClientLike {
  if (!isRecord(client)) {
    throw new TypeError("Expected a Pi RpcClient instance");
  }
  const required = ["start", "stop", "onEvent", "prompt", "steer", "followUp", "abort", "getState", "promptAndWait"];
  for (const key of required) {
    if (typeof client[key] !== "function") {
      throw new TypeError(`Pi RpcClient is missing ${key}()`);
    }
  }
  // Centralized adaptation point: Pi's concrete RpcClient has a structurally
  // narrower getEntries() return type than the kernel's RpcClientLike, so the
  // single guarded cast lives here instead of in every consumer.
  return client as unknown as RpcClientLike;
}
