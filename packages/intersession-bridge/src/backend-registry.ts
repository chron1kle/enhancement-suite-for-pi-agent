import { spawnSync } from "node:child_process";
import type { RpcClientOptions } from "@earendil-works/pi-coding-agent";
import {
  createAgyCliAdapter,
  type AgyModelCatalogItem,
  type AgyProcessRunner,
  type AgyProcessTreeProber,
} from "./agy-adapter.ts";
import type { ProfilePolicySpec } from "./spi.ts";
import {
  createDefaultClient,
  createPiRpcAdapter,
  type RpcClientLike,
  type WorkerRuntimeAdapter,
} from "./runtime-adapter.ts";
import type {
  ClassifiedError,
  ErrorCategory,
  SouthboundCliPrimitives,
  WorkerThinkingLevel,
} from "./types.ts";

export interface BackendPermissionIntent {
  readOnly: boolean;
  allowEdit: boolean;
  allowExec: boolean;
  sandbox?: boolean;
  effectiveTools: string[];
}

export interface BackendAdapterContext {
  workerName: string;
  cwd: string;
  profile: string;
  profileDir: string;
  systemPromptPath: string;
  cliPath?: string;
  sessionFile?: string;
  remoteSessionId?: string;
  initialLastTimestamp?: number;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  permissions: BackendPermissionIntent;
  noTools?: boolean;
  noExtensions?: boolean;
  env: Record<string, string>;
  onRemoteSessionId?: (conversationId: string) => void | Promise<void>;
  defaultPiCliPath?: string;
  createPiClient?: (options: RpcClientOptions) => RpcClientLike;
  agyBin?: string;
  agyTimeout?: string;
  agySandbox?: boolean;
  agySpillDir?: string;
  agyRunner?: AgyProcessRunner;
  agyDefaultModel?: string;
  agyDefaultProvider?: string;
  agyDefaultThinkingLevel?: WorkerThinkingLevel;
  agyBuiltinModels?: ReadonlyArray<AgyModelCatalogItem>;
  agyFirstTurnPromptFile?: string;
  /** In-memory first-turn prompt resolved by a policy SPI hook. */
  agyFirstTurnPromptContent?: string;
  agyNormalizeModel?: (rawModel?: string, thinkingLevel?: WorkerThinkingLevel) => string | undefined;
  probeIntervalMs?: number;
  maxZeroActivityMs?: number;
  agyProbeProcessTree?: AgyProcessTreeProber;
}

export interface BackendAvailabilityProbe {
  available: boolean;
  detail?: string;
}

export interface BackendPluginDescriptor {
  id: string;
  aliases?: string[];
  displayName: string;
  description: string;
  defaultModel?: string;
  defaultProvider?: string;
  /** When true, bare model ids not in the built-in catalog are passed through to the CLI. */
  allowUnlistedBareModel?: boolean;
  primitives: SouthboundCliPrimitives;
  classifyError(rawError: unknown): ClassifiedError;
  probeAvailability?(): Promise<BackendAvailabilityProbe>;
  createAdapter(ctx: BackendAdapterContext): WorkerRuntimeAdapter;
}

function errorText(rawError: unknown): string {
  if (rawError instanceof Error) return rawError.message;
  if (typeof rawError === "string") return rawError;
  try {
    return JSON.stringify(rawError);
  } catch {
    return String(rawError);
  }
}

function extractRetryAfterMs(message: string): number | undefined {
  const secMatch = message.match(/retry[-_\s]?(?:after|in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes)?/i);
  if (!secMatch) return undefined;
  const amount = Number(secMatch[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = (secMatch[2] ?? "s").toLowerCase();
  if (unit === "ms") return Math.round(amount);
  if (unit.startsWith("m")) return Math.round(amount * 60_000);
  return Math.round(amount * 1_000);
}

/**
 * Standard southbound error classifier shared by built-in backends and available
 * as a helper for custom third-party plugins.
 */
export function classifyCommonError(rawError: unknown): ClassifiedError {
  const message = errorText(rawError).trim() || "Unknown error";
  const lower = message.toLowerCase();
  const retryAfterMs = extractRetryAfterMs(message);

  const make = (category: ErrorCategory, retryable: boolean): ClassifiedError => ({
    category,
    retryable,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    message,
  });

  if (
    /\b429\b|\b402\b/.test(lower) ||
    /rate[\s_-]?limit|too many requests|quota|insufficient[\s_-]?quota|resource[\s_-]?exhausted|daily[\s_-]?limit|free[\s_-]?tier|billing[\s_-]?limit|credit[\s_-]?balance|payment[\s_-]?required|insufficient[\s_-]?credits|quota[\s_-]?exceeded|usage[\s_-]?limit|out[\s_-]?of[\s_-]?credits|exhausted[\s_-]?quota|额度|配额|余额不足|额度已用尽|配额不足/.test(lower)
  ) {
    return make("RATE_LIMIT", true);
  }

  if (
    /context[\s_-]?(?:length|window)|maximum context|token limit|prompt is too long|too many tokens|request too large/.test(lower)
  ) {
    return make("CONTEXT_OVERFLOW", false);
  }

  if (
    /\b(?:401|403)\b/.test(lower) ||
    /unauthorized|forbidden|authentication|invalid api key|token expired|credential|not logged in/.test(lower)
  ) {
    return make("AUTH", false);
  }

  if (
    /\b404\b/.test(lower) ||
    /model\s+(?:not\s+found|does\s+not\s+exist|unavailable|not\s+supported)|unknown\s+model|no\s+such\s+model/.test(lower)
  ) {
    return make("MODEL_NOT_FOUND", false);
  }

  if (
    /timed?\s*out|timeout|deadline[\s_-]?exceeded|etimedout/.test(lower)
  ) {
    return make("TIMEOUT", true);
  }

  if (
    /\b50[0234]\b|\b52[0-9]\b/.test(lower) ||
    /internal server error|bad gateway|service unavailable|gateway timeout|overloaded|upstream|econnreset|econnrefused|socket hang up|fetch failed|network error/.test(lower)
  ) {
    return make("UPSTREAM_5XX", true);
  }

  if (
    /\b400\b/.test(lower) ||
    /bad request|invalid[\s_-]?request|invalid[\s_-]?argument|malformed/.test(lower)
  ) {
    return make("INVALID_REQUEST", false);
  }

  return make("UNKNOWN", false);
}

/** Derive abstract permission intents from effective worker tools and optional profile policy. */
export function derivePermissionIntent(
  _profile: string,
  effectiveTools: readonly string[],
  sandbox?: boolean,
  profilePolicy?: ProfilePolicySpec,
): BackendPermissionIntent {
  const isReadOnlyProfile = profilePolicy?.readOnly === true;
  const allowEdit =
    !isReadOnlyProfile &&
    effectiveTools.some((t) => t === "edit" || t === "write");
  const allowExec =
    !isReadOnlyProfile &&
    effectiveTools.some((t) => t === "bash" || t === "powershell");
  return {
    readOnly: isReadOnlyProfile || (!allowEdit && !allowExec),
    allowEdit,
    allowExec,
    ...(sandbox !== undefined ? { sandbox } : {}),
    effectiveTools: [...effectiveTools],
  };
}

export const PI_RPC_PRIMITIVES: SouthboundCliPrimitives = {
  execution: {
    persistentProcess: true,
    runTurn: true,
    resumeTurn: true,
    steerActiveTurn: true,
    abortTurn: true,
  },
  model: {
    listModels: true,
    switchModelMode: "hot",
  },
  observation: {
    liveOutputDelta: true,
    nativeToolTelemetry: true,
    readHistory: true,
  },
  bridge: {
    interactiveUiSuspend: true,
    managedBgLifecycle: true,
    mountControlPlaneIpc: true,
    selfCompaction: true,
  },
};

export const AGY_CLI_PRIMITIVES: SouthboundCliPrimitives = {
  execution: {
    persistentProcess: false,
    runTurn: true,
    resumeTurn: true,
    steerActiveTurn: false,
    abortTurn: true,
  },
  model: {
    listModels: true,
    switchModelMode: "next_turn",
  },
  observation: {
    liveOutputDelta: false,
    nativeToolTelemetry: false,
    readHistory: true,
  },
  bridge: {
    interactiveUiSuspend: false,
    managedBgLifecycle: false,
    mountControlPlaneIpc: false,
    selfCompaction: false,
  },
};

export const piRpcBackendPlugin: BackendPluginDescriptor = {
  id: "pi-rpc",
  aliases: ["pi"],
  displayName: "Pi JSON-RPC",
  description: "Long-lived Pi JSON-RPC process (default)",
  primitives: PI_RPC_PRIMITIVES,
  classifyError: classifyCommonError,
  createAdapter(ctx: BackendAdapterContext): WorkerRuntimeAdapter {
    const cliPath = ctx.cliPath ?? ctx.defaultPiCliPath ?? "";
    const useNoTools = ctx.noTools === true || ctx.permissions.effectiveTools.length === 0;
    const rpcOptions: RpcClientOptions = {
      cliPath,
      cwd: ctx.cwd,
      model: ctx.model,
      env: ctx.env,
      args: [
        "--name",
        ctx.workerName,
        ...(ctx.systemPromptPath ? ["--system-prompt", ctx.systemPromptPath] : []),
        ...(useNoTools ? ["--no-tools"] : ["--tools", ctx.permissions.effectiveTools.join(",")]),
        ...(ctx.noExtensions === true ? ["--no-extensions"] : []),
        ...(ctx.thinkingLevel ? ["--thinking", ctx.thinkingLevel] : []),
        ...(ctx.sessionFile ? ["--session", ctx.sessionFile] : []),
      ],
    };
    const client = ctx.createPiClient
      ? ctx.createPiClient(rpcOptions)
      : createDefaultClient(rpcOptions);
    return createPiRpcAdapter(client);
  },
};

export const agyCliBackendPlugin: BackendPluginDescriptor = {
  id: "agy-cli",
  aliases: ["agy"],
  displayName: "Antigravity CLI",
  description: "Google Antigravity CLI single-shot JSON runtime",
  defaultProvider: "agy",
  allowUnlistedBareModel: true,
  primitives: AGY_CLI_PRIMITIVES,
  classifyError: classifyCommonError,
  async probeAvailability(): Promise<BackendAvailabilityProbe> {
    const bin = process.env.PI_DELEGATION_AGY_BIN?.trim() || "agy";
    try {
      const check = spawnSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 3_000,
        windowsHide: true,
      });
      if (check.error) {
        return { available: false, detail: check.error.message };
      }
      return {
        available: check.status === 0,
        detail: (check.stdout || check.stderr || "").trim() || `exit=${check.status}`,
      };
    } catch (error) {
      return {
        available: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  },
  createAdapter(ctx: BackendAdapterContext): WorkerRuntimeAdapter {
    const isPiCliPath = (p?: string): boolean =>
      Boolean(p && (p === ctx.defaultPiCliPath || /[/\\]dist[/\\]cli\.js$/i.test(p)));
    const agyBin =
      ctx.cliPath && !isPiCliPath(ctx.cliPath)
        ? ctx.cliPath
        : (ctx.agyBin ?? process.env.PI_DELEGATION_AGY_BIN ?? "agy");
    return createAgyCliAdapter({
      workerName: ctx.workerName,
      cwd: ctx.cwd,
      agyBin,
      model: ctx.model,
      defaultModel: ctx.agyDefaultModel,
      defaultProvider: ctx.agyDefaultProvider,
      defaultThinkingLevel: ctx.agyDefaultThinkingLevel,
      builtinModels: ctx.agyBuiltinModels,
      firstTurnPromptFile: ctx.agyFirstTurnPromptFile,
      firstTurnPromptContent: ctx.agyFirstTurnPromptContent,
      normalizeModel: ctx.agyNormalizeModel,
      thinkingLevel: ctx.thinkingLevel,
      tools: ctx.permissions.effectiveTools,
      profile: ctx.profile,
      readOnly: ctx.permissions.readOnly,
      profileDir: ctx.profileDir,
      timeout: ctx.agyTimeout,
      sandbox: ctx.permissions.sandbox ?? ctx.agySandbox,
      spillDir: ctx.agySpillDir,
      sessionFile: ctx.sessionFile,
      remoteSessionId: ctx.remoteSessionId,
      initialLastTimestamp: ctx.initialLastTimestamp,
      env: ctx.env,
      runner: ctx.agyRunner,
      probeIntervalMs: ctx.probeIntervalMs,
      maxZeroActivityMs: ctx.maxZeroActivityMs,
      probeProcessTree: ctx.agyProbeProcessTree,
      onRemoteSessionId: ctx.onRemoteSessionId,
    });
  },
};

export class BackendRegistry {
  private readonly plugins = new Map<string, BackendPluginDescriptor>();
  private readonly aliases = new Map<string, string>();
  private defaultId = "pi-rpc";

  register(plugin: BackendPluginDescriptor, options: { overwrite?: boolean } = {}): void {
    const id = plugin.id.trim();
    if (!id) throw new Error("Backend plugin id cannot be empty");
    const key = id.toLowerCase();
    if (this.plugins.has(key) && !options.overwrite) {
      throw new Error(`Backend plugin already registered: ${id}`);
    }
    this.plugins.set(key, plugin);
    this.aliases.set(key, key);
    for (const rawAlias of plugin.aliases ?? []) {
      const aliasKey = rawAlias.trim().toLowerCase();
      if (!aliasKey) continue;
      if (this.aliases.has(aliasKey) && this.aliases.get(aliasKey) !== key && !options.overwrite) {
        throw new Error(`Backend alias "${rawAlias}" is already registered`);
      }
      this.aliases.set(aliasKey, key);
    }
  }

  setDefaultId(id: string): void {
    const resolved = this.resolve(id);
    if (!resolved) throw new Error(`Cannot set default backend to unregistered id: ${id}`);
    this.defaultId = resolved.id;
  }

  getDefaultId(): string {
    return this.defaultId;
  }

  resolve(rawId?: string): BackendPluginDescriptor | undefined {
    const trimmed = rawId?.trim();
    const lookup = (trimmed || this.defaultId).toLowerCase();
    const canonicalKey = this.aliases.get(lookup);
    if (!canonicalKey) return undefined;
    return this.plugins.get(canonicalKey);
  }

  normalizeId(rawId?: string): string {
    const trimmed = rawId?.trim();
    if (!trimmed) return this.defaultId;
    const resolved = this.resolve(trimmed);
    return resolved ? resolved.id : trimmed;
  }

  has(rawId: string): boolean {
    return this.resolve(rawId) !== undefined;
  }

  list(): BackendPluginDescriptor[] {
    return [...this.plugins.values()];
  }

  listIds(): string[] {
    return this.list().map((plugin) => plugin.id);
  }
}

export function createDefaultBackendRegistry(): BackendRegistry {
  const registry = new BackendRegistry();
  registry.register(piRpcBackendPlugin);
  registry.register(agyCliBackendPlugin);
  return registry;
}

export const defaultBackendRegistry = createDefaultBackendRegistry();
