import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  JsonObject,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type MarkdownTransformer,
  type MarkdownTransformerOptions,
  type RegisteredCommand,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createBranchMemoryExtension, resetProcessSessionBridge } from "../src/index.ts";

export function makeTempDir(prefix = "pi-branch-mem-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function makeUser(text: string, ts = Date.now()): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

export function makeAssistantText(text: string, ts = Date.now()): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ts,
  };
}

export function makeAssistantToolCalls(
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
  text?: string,
  ts = Date.now(),
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text !== undefined) {
    content.push({ type: "text", text });
  }
  for (const c of calls) {
    content.push({
      type: "toolCall",
      id: c.id,
      name: c.name,
      arguments: c.arguments,
    });
  }
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: ts,
  };
}

export function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
  ts = Date.now(),
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: ts,
  };
}

export function getMessageText(msg: AgentMessage): string {
  const rec = msg as unknown as { content?: unknown };
  if (typeof rec.content === "string") return rec.content;
  if (Array.isArray(rec.content)) {
    return rec.content
      .filter(
        (b): b is { type: "text"; text: string } =>
          Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"),
      )
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

export function createIdentityTheme(): Theme {
  return {
    fg: (_color: unknown, text: string) => text,
    bg: (_color: unknown, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
    strikethrough: (text: string) => text,
  } as unknown as Theme;
}

export interface BranchMemoryTestHarness {
  sm: SessionManager;
  tools: Map<string, ToolDefinition<any, any, any>>;
  handlers: Map<string, Array<(event: any, ctx: any) => any>>;
  commands: Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>;
  markdownTransformers: Array<{
    transformer: MarkdownTransformer;
    options?: MarkdownTransformerOptions;
  }>;
  notifications: Array<{ message: string; type: string }>;
  customOverlayCalls: number;
  callTool(name: string, params: Record<string, unknown>): Promise<any>;
  runContext(messages: AgentMessage[]): Promise<{ messages: AgentMessage[]; returned?: AgentMessage[] }>;
  emitMessageEnd(message: AgentMessage): Promise<AgentMessage>;
  emitEvent(eventName: string, payload?: Record<string, unknown>): Promise<any>;
  runCommand(name: string, args: string, modeOverride?: "tui" | "print"): Promise<void>;
  setSessionManager(nextSm: SessionManager): void;
}

export function createBranchMemoryHarness(options: {
  sessionManager?: SessionManager;
  env?: NodeJS.ProcessEnv;
  mode?: "tui" | "rpc" | "print";
  hasUI?: boolean;
  customUiHandler?: (factory: any, opts: any) => Promise<any>;
  resetBridge?: boolean;
} = {}): BranchMemoryTestHarness {
  if (options.resetBridge) {
    resetProcessSessionBridge();
  }

  let sm = options.sessionManager ?? SessionManager.inMemory();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  const markdownTransformers: Array<{
    transformer: MarkdownTransformer;
    options?: MarkdownTransformerOptions;
  }> = [];
  const notifications: Array<{ message: string; type: string }> = [];
  let currentMode: "tui" | "rpc" | "print" = options.mode ?? "print";
  let customOverlayCalls = 0;

  const theme = createIdentityTheme();

  const makeCtx = (): ExtensionContext => ({
    ui: {
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      notify: (message, type = "info") => {
        notifications.push({ message, type });
      },
      onTerminalInput: () => () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: () => {},
      setFooter: () => {},
      setHeader: () => {},
      setTitle: () => {},
      custom: async (factory: any, overlayOpts: any) => {
        customOverlayCalls++;
        if (options.customUiHandler) {
          return options.customUiHandler(factory, overlayOpts);
        }
        return undefined;
      },
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => "",
      editor: async () => undefined,
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      theme,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "N/A" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    },
    get mode() {
      return currentMode;
    },
    hasUI: options.hasUI ?? currentMode === "tui",
    cwd: sm.getCwd(),
    get sessionManager() {
      return sm;
    },
    modelRegistry: {} as any,
    model: undefined,
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
  });

  const makeToolCtx = (): ExtensionToolContext => ({
    ...makeCtx(),
    tools: [],
    executeTool: async () => ({
      toolCall: { type: "toolCall", id: "0", name: "noop", arguments: {} },
      result: { content: [], details: {} },
      isError: true,
    }),
  });

  const makeCmdCtx = (): ExtensionCommandContext => ({
    ...makeCtx(),
    getSystemPromptOptions: () => ({ cwd: sm.getCwd() }) as any,
    waitForIdle: async () => {},
    newSession: async () => ({ cancelled: false }),
    fork: async () => ({ cancelled: false }),
    navigateTree: async () => ({ cancelled: false }),
    switchSession: async () => ({ cancelled: false }),
    reload: async () => {},
  });

  const api: Partial<ExtensionAPI> = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, opts: Omit<RegisteredCommand, "name" | "sourceInfo">) {
      commands.set(name, opts);
    },
    registerMarkdownTransformer(
      transformer: MarkdownTransformer,
      opts?: MarkdownTransformerOptions,
    ) {
      markdownTransformers.push({ transformer, options: opts });
    },
  };

  createBranchMemoryExtension({ env: options.env ?? {} })(api as ExtensionAPI);

  return {
    get sm() {
      return sm;
    },
    tools,
    handlers,
    commands,
    markdownTransformers,
    notifications,
    get customOverlayCalls() {
      return customOverlayCalls;
    },
    setSessionManager(nextSm: SessionManager) {
      sm = nextSm;
    },
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool "${name}" not registered`);
      return tool.execute("call-1", params, undefined, undefined, makeToolCtx());
    },
    async runContext(messages: AgentMessage[]) {
      const ctx = makeCtx();
      let current = [...messages];
      let returned: AgentMessage[] | undefined;
      for (const h of handlers.get("context") ?? []) {
        const res = await h({ type: "context", messages: current }, ctx);
        if (res?.messages) {
          current = res.messages;
          returned = res.messages;
        }
      }
      return { messages: current, returned };
    },
    async emitMessageEnd(message: AgentMessage) {
      const ctx = makeCtx();
      let current = message;
      for (const h of handlers.get("message_end") ?? []) {
        const res = await h({ type: "message_end", message: current }, ctx);
        if (res?.message) {
          current = res.message;
        }
      }
      return current;
    },
    async emitEvent(eventName: string, payload: Record<string, unknown> = {}) {
      const ctx = makeCtx();
      let lastResult: any;
      for (const h of handlers.get(eventName) ?? []) {
        const res = await h({ type: eventName, ...payload }, ctx);
        if (res !== undefined) lastResult = res;
      }
      return lastResult;
    },
    async runCommand(name: string, args: string, modeOverride?: "tui" | "print") {
      const cmd = commands.get(name);
      if (!cmd) throw new Error(`Command "${name}" not registered`);
      const prevMode = currentMode;
      if (modeOverride) currentMode = modeOverride;
      try {
        await cmd.handler(args, makeCmdCtx());
      } finally {
        currentMode = prevMode;
      }
    },
  };
}
