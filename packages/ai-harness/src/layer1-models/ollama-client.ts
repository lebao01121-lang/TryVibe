import { existsSync } from 'node:fs';
import os from 'node:os';
import { foldVietnamese } from '@atelier/contracts';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  type CircuitState,
} from './circuit-breaker';
import {
  OllamaPriorityQueue,
  OllamaQueueOverloadedError,
  OllamaRequestPriority,
  type OllamaPriorityQueueStats,
  type OllamaQueueLease,
} from './ollama-priority-queue';

export const DEFAULT_OLLAMA_BASE_URL_HOST = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_BASE_URL_DOCKER = 'http://host.docker.internal:11434';
export const DEFAULT_OLLAMA_MAIN_MODEL = 'qwen3.5:4b';
export const DEFAULT_OLLAMA_FAST_MODEL = 'qwen3:4b-instruct-2507-q4_K_M';
/**
 * Thinking-only Ollama tags (e.g. `qwen3:4b` = Qwen3-4B-2507 THINKING) leak untagged English
 * reasoning even with `think: false`, so they are skipped for customer chat.
 */
export const THINKING_ONLY_CHAT_MODEL_DENYLIST: readonly string[] = [
  'qwen3:4b',
  'qwen3:4b-thinking-2507',
];
/** Legacy lightweight fallback chat model kept for low-RAM machines. */
export const LEGACY_OLLAMA_LIGHT_MODEL = 'qwen2.5:3b';
export const DEFAULT_OLLAMA_EMBED_MODEL = 'nomic-embed-text';
export const DEFAULT_OLLAMA_EMBED_DIM = 768;
export const DEFAULT_OLLAMA_NUM_CTX = 4096;
export const DEFAULT_OLLAMA_KEEP_ALIVE = '30m';
export const DEFAULT_OLLAMA_TIMEOUT_MS = 30_000;
/** Embeddings run 100% on CPU by default (0 MB GPU VRAM) so the chat model keeps the whole GPU. */
export const DEFAULT_OLLAMA_EMBED_NUM_GPU = 0;
/** Default max generated tokens for customer chat replies (short, direct answers). */
export const DEFAULT_OLLAMA_CHAT_NUM_PREDICT = 320;
/** TTL for cached `/api/tags` health snapshots used by `checkHealth()` (non-forced). */
export const OLLAMA_HEALTH_CACHE_TTL_MS = 45_000;
export const OLLAMA_WARMUP_TIMEOUT_MS = 25_000;
const CATVTON_PROBE_TIMEOUT_MS = 1_000;
export const OLLAMA_EMBED_CACHE_MAX_ENTRIES = 500;
export const OLLAMA_EMBED_CACHE_TTL_MS = 10 * 60 * 1000;

export interface OllamaToolFunctionSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface OllamaToolDefinition {
  type: 'function';
  function: OllamaToolFunctionSchema;
}

export interface OllamaToolCall {
  id?: string;
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

export interface OllamaChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: readonly string[];
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
}

export interface OllamaClientOptions {
  baseUrl?: string;
  mainModel?: string;
  fastModel?: string;
  embedModel?: string;
  numCtx?: number;
  keepAlive?: string | number;
  timeoutMs?: number;
  circuitBreaker?: CircuitBreaker;
  offlineMode?: boolean;
  /** Optional shared or custom priority queue bulkhead for live `/api/chat` requests. */
  priorityQueue?: OllamaPriorityQueue;
  /** Enables the priority queue bulkhead around live `/api/chat` calls (defaults to `true`). */
  enablePriorityQueue?: boolean;
  /** ai-tryon origin asked before every model load (defaults to `AI_TRYON_SERVICE_URL`). */
  aiTryonServiceUrl?: string;
}

export interface OllamaChatRequest {
  model?: string;
  messages: readonly OllamaChatMessage[];
  tools?: readonly OllamaToolDefinition[];
  jsonSchema?: Record<string, unknown>;
  format?: 'json' | Record<string, unknown>;
  /**
   * Controls Qwen 3 / Qwen 3.5 reasoning mode in Ollama `/api/chat`.
   * Defaults to `false` for fast deterministic tool-calling, JSON, and Vietnamese chat replies.
   */
  think?: boolean;
  temperature?: number;
  topP?: number;
  numCtx?: number;
  /** Max tokens to generate (`options.num_predict`). */
  numPredict?: number;
  /** Number of layers offloaded to GPU (`options.num_gpu`); `0` forces CPU-only. */
  numGpu?: number;
  keepAlive?: string | number;
  timeoutMs?: number;
  /** Priority tier in `OllamaPriorityQueue` (defaults to `OllamaRequestPriority.P0_REALTIME_CHAT`). */
  priority?: OllamaRequestPriority;
  /** Optional maximum time in ms to wait in `OllamaPriorityQueue` before rejecting/falling back. */
  queueMaxWaitMs?: number;
  /** Optional `AbortSignal` to cancel waiting in the priority queue or abort the live HTTP request. */
  signal?: AbortSignal;
  allowFallback?: boolean;
  fallbackText?: string;
}

export interface OllamaWarmUpResult {
  warmed: boolean;
  model: string;
  latencyMs: number;
}

export interface OllamaChatResponse {
  content: string;
  toolCalls: OllamaToolCall[];
  model: string;
  aiProvider: 'ollama' | 'rule_fallback';
  usedFallback: boolean;
  fallbackReason?: string;
  promptEvalCount: number;
  evalCount: number;
  totalDurationMs: number;
  evalDurationMs: number;
  tokensPerSec: number;
  latencyMs: number;
  costUsd: 0;
  circuitState: CircuitState;
}

export interface OllamaStreamChunk {
  delta: string;
  done: boolean;
  toolCalls?: OllamaToolCall[];
  model?: string;
  promptEvalCount?: number;
  evalCount?: number;
  totalDurationMs?: number;
  evalDurationMs?: number;
  tokensPerSec?: number;
  costUsd: 0;
}

export interface OllamaHealthResult {
  reachable: boolean;
  baseUrl: string;
  models: string[];
  activeMainModel: string;
  activeFastModel: string;
  activeEmbedModel: string;
  circuitState: CircuitState;
  latencyMs: number;
}

export interface OllamaEmbeddingOptions {
  baseUrl?: string;
  model?: string;
  dimension?: number;
  keepAlive?: string;
  timeoutMs?: number;
  offlineMode?: boolean;
  /**
   * GPU layers for the embedding model (`options.num_gpu`). Defaults to `OLLAMA_EMBED_NUM_GPU`
   * env, falling back to `0` (CPU-only, 0 MB VRAM).
   */
  numGpu?: number;
  /** Max in-memory LRU cache entries (default 500, `0` disables caching). */
  cacheMaxEntries?: number;
  /** LRU cache TTL in milliseconds (default 10 minutes). */
  cacheTtlMs?: number;
}

export interface OllamaEmbeddingResult {
  embedding: number[];
  model: string;
  dimension: number;
  usedFallback: boolean;
  latencyMs: number;
  costUsd: 0;
}

export interface OllamaBatchEmbeddingResult {
  embeddings: number[][];
  model: string;
  dimension: number;
  usedFallback: boolean;
  latencyMs: number;
  costUsd: 0;
}

export function resolveOllamaBaseUrl(explicitBaseUrl?: string): string {
  const configured = (explicitBaseUrl ?? process.env.OLLAMA_BASE_URL ?? '').trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  const inDocker = existsSync('/.dockerenv');
  return inDocker ? DEFAULT_OLLAMA_BASE_URL_DOCKER : DEFAULT_OLLAMA_BASE_URL_HOST;
}

/**
 * Strips a `data:image/<type>;base64,` prefix (case-insensitive) and all whitespace/newlines,
 * returning raw base64 suitable for Ollama multimodal `/api/chat` `message.images` payloads
 * (returns `''` if input is empty).
 */
export function stripDataUrlBase64Prefix(rawImage: string): string {
  if (!rawImage || typeof rawImage !== 'string') {
    return '';
  }
  return rawImage
    .trim()
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '')
    .replace(/\s+/g, '');
}

/**
 * Strips a `data:image/<type>;base64,` prefix and validates base64 characters,
 * returning empty string if the input is empty or contains non-base64 characters.
 */
export function normalizeOllamaImageBase64(raw: string): string {
  const stripped = stripDataUrlBase64Prefix(raw);
  if (!stripped || !/^[A-Za-z0-9+/=_-]+$/.test(stripped)) {
    return '';
  }
  return stripped;
}

function normalizeOllamaChatMessages(
  messages: readonly OllamaChatMessage[],
): OllamaChatMessage[] {
  return messages.map((msg) =>
    msg.images && msg.images.length > 0
      ? {
          ...msg,
          images: msg.images.map(stripDataUrlBase64Prefix).filter(Boolean),
        }
      : msg,
  );
}

function modelMatchesName(installed: string, target: string): boolean {
  const normInstalled = installed.trim().toLowerCase();
  const normTarget = target.trim().toLowerCase();
  if (!normInstalled || !normTarget) {
    return false;
  }
  return (
    normInstalled === normTarget ||
    normInstalled === `${normTarget}:latest` ||
    normInstalled.startsWith(`${normTarget}-`)
  );
}

function hasInstalledModel(
  installedModels: readonly string[],
  target: string,
): boolean {
  return installedModels.some((m) => modelMatchesName(m, target));
}

function findInstalledModel(
  installedModels: readonly string[],
  target: string,
): string | undefined {
  const normTarget = target.trim().toLowerCase();
  const exact = installedModels.find((m) => {
    const norm = m.trim().toLowerCase();
    return norm === normTarget || norm === `${normTarget}:latest`;
  });
  if (exact) {
    return exact.trim();
  }
  const prefixed = installedModels.find((m) => modelMatchesName(m, target));
  return prefixed?.trim();
}

/**
 * Returns `true` for Ollama tags that are thinking-only (always emit untagged reasoning even with
 * `think: false`) and must never be used as the customer chat model. Exact name / `:latest` match.
 */
export function isThinkingOnlyChatModel(model: string): boolean {
  const norm = (model ?? '').trim().toLowerCase();
  if (!norm) {
    return false;
  }
  return THINKING_ONLY_CHAT_MODEL_DENYLIST.some((denied) => {
    const d = denied.toLowerCase();
    return norm === d || norm === `${d}:latest`;
  });
}

export function resolveDefaultMainModel(
  installedModels?: readonly string[],
  explicitModel?: string,
): string {
  const configured = (explicitModel ?? process.env.OLLAMA_MAIN_MODEL ?? '').trim();
  const totalRamGb = os.totalmem() / (1024 * 1024 * 1024);
  const freeRamGb = os.freemem() / (1024 * 1024 * 1024);
  const isConstrainedRam = totalRamGb <= 16.5 || freeRamGb < 6;

  if (installedModels && installedModels.length > 0) {
    if (configured && hasInstalledModel(installedModels, configured)) {
      return configured;
    }

    if (
      isConstrainedRam &&
      !hasInstalledModel(installedModels, DEFAULT_OLLAMA_MAIN_MODEL) &&
      hasInstalledModel(installedModels, DEFAULT_OLLAMA_FAST_MODEL)
    ) {
      return DEFAULT_OLLAMA_FAST_MODEL;
    }

    if (hasInstalledModel(installedModels, DEFAULT_OLLAMA_MAIN_MODEL)) {
      return DEFAULT_OLLAMA_MAIN_MODEL;
    }

    if (hasInstalledModel(installedModels, DEFAULT_OLLAMA_FAST_MODEL)) {
      return DEFAULT_OLLAMA_FAST_MODEL;
    }

    if (configured) {
      return configured;
    }

    return installedModels[0];
  }

  if (configured) {
    return configured;
  }

  // Without an installed-model snapshot, never guess a model that may not be pulled:
  // keep the canonical Local AI 0đ main model.
  return DEFAULT_OLLAMA_MAIN_MODEL;
}

/**
 * Resolves the low-latency chat model for customer-facing replies.
 * Priority: configured fast model (if installed AND not thinking-only)
 * -> `qwen3:4b-instruct-2507-q4_K_M` -> `qwen2.5:3b` -> `qwen3.5:4b` (main)
 * -> first installed non-thinking model -> `configuredFastModel || DEFAULT_OLLAMA_FAST_MODEL`.
 * Returns the exact installed tag name when matched so Ollama never receives a missing tag.
 */
export function resolveFastChatModel(
  installedModels?: readonly string[],
  configuredFastModel?: string,
): string {
  const rawConfigured = (configuredFastModel ?? '').trim();
  const configured =
    rawConfigured && !isThinkingOnlyChatModel(rawConfigured) ? rawConfigured : '';
  if (installedModels && installedModels.length > 0) {
    const usable = installedModels.filter((m) => !isThinkingOnlyChatModel(m));
    for (const candidate of [
      configured,
      DEFAULT_OLLAMA_FAST_MODEL,
      LEGACY_OLLAMA_LIGHT_MODEL,
      DEFAULT_OLLAMA_MAIN_MODEL,
    ]) {
      if (!candidate) {
        continue;
      }
      const found = findInstalledModel(usable, candidate);
      if (found) {
        return found;
      }
    }
    const firstChatCapable = usable.find((m) => !/embed/i.test(m));
    return firstChatCapable ?? installedModels[0];
  }
  return configured || DEFAULT_OLLAMA_FAST_MODEL;
}

function buildOllamaChatOptions(
  request: OllamaChatRequest,
  defaultNumCtx: number,
): Record<string, unknown> {
  const options: Record<string, unknown> = {
    temperature: request.temperature ?? 0.1,
    top_p: request.topP ?? 0.9,
    num_ctx: request.numCtx ?? defaultNumCtx,
  };
  if (typeof request.numPredict === 'number' && Number.isFinite(request.numPredict)) {
    options.num_predict = Math.trunc(request.numPredict);
  }
  if (typeof request.numGpu === 'number' && Number.isFinite(request.numGpu)) {
    options.num_gpu = Math.trunc(request.numGpu);
  }
  return options;
}

function normalizeToolCallEntry(raw: unknown): OllamaToolCall | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const fnObj =
    obj.function && typeof obj.function === 'object' && !Array.isArray(obj.function)
      ? (obj.function as Record<string, unknown>)
      : obj;

  const name = typeof fnObj.name === 'string' ? fnObj.name.trim() : '';
  if (!name) {
    return null;
  }

  let args: Record<string, unknown> = {};
  const rawArgs = fnObj.arguments ?? fnObj.args ?? fnObj.parameters;
  if (typeof rawArgs === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      args = {};
    }
  } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    args = rawArgs as Record<string, unknown>;
  }

  return {
    ...(typeof obj.id === 'string' && obj.id ? { id: obj.id } : {}),
    function: {
      name,
      arguments: args,
    },
  };
}

function extractToolCallsFromJsonBlock(jsonCandidate: string): OllamaToolCall[] {
  const trimmed = jsonCandidate.trim();
  if (!trimmed) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed
        .map((item) => normalizeToolCallEntry(item))
        .filter((tc): tc is OllamaToolCall => tc !== null);
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.tool_calls)) {
        return rec.tool_calls
          .map((item) => normalizeToolCallEntry(item))
          .filter((tc): tc is OllamaToolCall => tc !== null);
      }
      if (rec.tool_call && typeof rec.tool_call === 'object') {
        const single = normalizeToolCallEntry(rec.tool_call);
        return single ? [single] : [];
      }
      const direct = normalizeToolCallEntry(rec);
      return direct ? [direct] : [];
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Strips `<think>...</think>` reasoning blocks emitted by thinking-capable local models
 * (e.g. Qwen3 / Qwen3.5) so user-facing replies, JSON payloads, and tool-call fallbacks stay clean.
 */
export function stripThinkingBlocks(content: string): string {
  if (!content || typeof content !== 'string') {
    return '';
  }
  const withoutTags = content
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*?<\/think>/i, '')
    .replace(/<\/?think>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return stripUntaggedReasoningPreamble(withoutTags);
}

const UNTAGGED_REASONING_OPENER = /^(?:Okay|Ok,|Alright|Let me|Let's|First,|Hmm)/i;
const VIETNAMESE_DIACRITIC_REGEX =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

/**
 * Removes an untagged English reasoning preamble (e.g. "Okay, let me figure out...") that
 * thinking-only local models emit without `<think>` tags, but ONLY when it is followed by a
 * Vietnamese (diacritic) paragraph. Content without a Vietnamese answer is returned unchanged.
 */
export function stripUntaggedReasoningPreamble(content: string): string {
  if (!content || typeof content !== 'string') {
    return '';
  }
  const trimmed = content.trimStart();
  if (!UNTAGGED_REASONING_OPENER.test(trimmed)) {
    return content;
  }
  const paragraphs = trimmed.split(/\n[ \t]*\n/);
  if (paragraphs.length < 2) {
    return content;
  }
  const firstVietnameseIdx = paragraphs.findIndex((p) => VIETNAMESE_DIACRITIC_REGEX.test(p));
  if (firstVietnameseIdx <= 0) {
    // Either no Vietnamese answer at all, or the opener paragraph itself is Vietnamese.
    return content;
  }
  return paragraphs.slice(firstVietnameseIdx).join('\n\n').trim();
}

/**
 * Fallback parser for quantized local models (e.g. Qwen3.5 / Qwen2.5) that occasionally
 * emit `<tool_call>{...}</tool_call>` tags or fenced ```json tool-call blocks inside `message.content`.
 */
export function parseToolCallsFromContent(content: string): {
  toolCalls: OllamaToolCall[];
  cleanedContent: string;
} {
  if (!content || typeof content !== 'string') {
    return { toolCalls: [], cleanedContent: '' };
  }

  const found: OllamaToolCall[] = [];
  let cleaned = stripThinkingBlocks(content);

  // 1. Parse <tool_call>...</tool_call> tags
  const tagRegex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  cleaned = cleaned.replace(tagRegex, (fullMatch, inner: string) => {
    const parsed = extractToolCallsFromJsonBlock(inner);
    if (parsed.length > 0) {
      found.push(...parsed);
      return '';
    }
    return fullMatch;
  });

  // 2. Parse fenced ```json ... ``` blocks that carry tool call structures
  if (found.length === 0) {
    const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
    cleaned = cleaned.replace(fenceRegex, (fullMatch, inner: string) => {
      const parsed = extractToolCallsFromJsonBlock(inner);
      if (parsed.length > 0) {
        found.push(...parsed);
        return '';
      }
      return fullMatch;
    });
  }

  return {
    toolCalls: found,
    cleanedContent: cleaned.replace(/\n{3,}/g, '\n\n').trim(),
  };
}

interface RawOllamaChatResponse {
  model?: string;
  message?: {
    role?: string;
    content?: string;
    tool_calls?: unknown[];
  };
  done?: boolean;
  total_duration?: number;
  eval_duration?: number;
  prompt_eval_count?: number;
  eval_count?: number;
}

export class OllamaModelClient {
  private readonly baseUrl: string;
  private readonly configuredMainModel?: string;
  private readonly fastModel: string;
  private readonly embedModel: string;
  private readonly numCtx: number;
  private readonly keepAlive: string | number;
  private readonly timeoutMs: number;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly priorityQueue: OllamaPriorityQueue | null;
  private readonly offlineMode: boolean;
  private readonly aiTryonServiceUrl: string;

  private cachedInstalledModels: string[] | null = null;
  private modelsCachedAt = 0;

  constructor(options: OllamaClientOptions = {}) {
    this.offlineMode = options.offlineMode === true || options.baseUrl === '';
    this.baseUrl = this.offlineMode ? '' : resolveOllamaBaseUrl(options.baseUrl);
    this.configuredMainModel =
      options.mainModel?.trim() || process.env.OLLAMA_MAIN_MODEL?.trim() || undefined;
    this.fastModel =
      options.fastModel?.trim() ||
      process.env.OLLAMA_FAST_MODEL?.trim() ||
      DEFAULT_OLLAMA_FAST_MODEL;
    this.embedModel =
      options.embedModel?.trim() ||
      process.env.OLLAMA_EMBED_MODEL?.trim() ||
      DEFAULT_OLLAMA_EMBED_MODEL;
    const envCtx = Number(process.env.OLLAMA_NUM_CTX ?? DEFAULT_OLLAMA_NUM_CTX);
    this.numCtx =
      options.numCtx ??
      (Number.isFinite(envCtx) && envCtx > 0 ? envCtx : DEFAULT_OLLAMA_NUM_CTX);
    this.keepAlive =
      options.keepAlive ?? process.env.OLLAMA_KEEP_ALIVE ?? DEFAULT_OLLAMA_KEEP_ALIVE;
    const envTimeout = Number(
      process.env.OLLAMA_TIMEOUT_MS ?? DEFAULT_OLLAMA_TIMEOUT_MS,
    );
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0
        ? envTimeout
        : DEFAULT_OLLAMA_TIMEOUT_MS);
    this.circuitBreaker =
      options.circuitBreaker ??
      new CircuitBreaker({
        name: 'ollama-model-client',
        failureThreshold: 3,
        cooldownMs: 30_000,
      });
    this.priorityQueue =
      options.enablePriorityQueue === false
        ? null
        : (options.priorityQueue ?? new OllamaPriorityQueue());
    this.aiTryonServiceUrl = (
      options.aiTryonServiceUrl ?? process.env.AI_TRYON_SERVICE_URL ?? ''
    )
      .trim()
      .replace(/\/+$/, '');
  }

  /**
   * CatVTON (~5 GB) and the chat model (~4 GB) do not fit in 16 GB unified memory together,
   * and `num_gpu: 0` uses the same RAM on a Mac, so the model must not load during a render.
   */
  private async assertCatVtonIdle(): Promise<void> {
    if (!this.aiTryonServiceUrl) return;
    let busy = false;
    try {
      const res = await fetch(`${this.aiTryonServiceUrl}/health`, {
        signal: AbortSignal.timeout(CATVTON_PROBE_TIMEOUT_MS),
      });
      const body = (await res.json()) as { activeGpuJobs?: number };
      busy = (body.activeGpuJobs ?? 0) > 0;
    } catch (error) {
      // Refused = service down, so nothing renders. A timeout = alive but overloaded: assume busy.
      busy = error instanceof Error && error.name === 'TimeoutError';
    }
    if (busy) throw new Error('CATVTON_GPU_BUSY');
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public getTimeoutMs(): number {
    return this.timeoutMs;
  }

  public getFastModel(): string {
    return this.fastModel;
  }

  /**
   * Low-latency customer chat model resolved against the cached installed-model list
   * (`qwen3:4b-instruct-2507-q4_K_M` -> `qwen2.5:3b` -> `qwen3.5:4b` -> first installed).
   */
  public getChatModel(): string {
    return resolveFastChatModel(this.cachedInstalledModels ?? undefined, this.fastModel);
  }

  public getNumCtx(): number {
    return this.numCtx;
  }

  public getKeepAlive(): string | number {
    return this.keepAlive;
  }

  /** Default `num_predict` budget for customer chat replies (`OLLAMA_CHAT_NUM_PREDICT`, default 320). */
  public getChatNumPredict(): number {
    const envVal = Number(process.env.OLLAMA_CHAT_NUM_PREDICT ?? DEFAULT_OLLAMA_CHAT_NUM_PREDICT);
    return Number.isFinite(envVal) && envVal > 0
      ? Math.trunc(envVal)
      : DEFAULT_OLLAMA_CHAT_NUM_PREDICT;
  }

  public getEmbedModel(): string {
    return this.embedModel;
  }

  public getMainModel(): string {
    return resolveDefaultMainModel(
      this.cachedInstalledModels ?? undefined,
      this.configuredMainModel,
    );
  }

  public getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  public getPriorityQueue(): OllamaPriorityQueue | null {
    return this.priorityQueue;
  }

  public getPriorityQueueStats(): OllamaPriorityQueueStats | null {
    return this.priorityQueue ? this.priorityQueue.getStats() : null;
  }

  public isOfflineMode(): boolean {
    return this.offlineMode;
  }

  public isLiveAvailable(): boolean {
    return !this.offlineMode && this.circuitBreaker.getState() !== 'OPEN';
  }

  public async listModels(forceRefresh = false): Promise<string[]> {
    if (this.offlineMode || !this.baseUrl) {
      return [];
    }
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedInstalledModels &&
      now - this.modelsCachedAt < 15_000
    ) {
      return [...this.cachedInstalledModels];
    }

    const response = await fetch(`${this.baseUrl}/api/tags`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3_000),
    });

    if (!response.ok) {
      throw new Error(`Ollama /api/tags returned HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      models?: Array<{ name?: string; model?: string }>;
    };
    const names = (data.models ?? [])
      .map((m) => (m.name ?? m.model ?? '').trim())
      .filter(Boolean);

    this.cachedInstalledModels = names;
    this.modelsCachedAt = now;
    return [...names];
  }

  public async checkHealth(forceRefresh = false): Promise<OllamaHealthResult> {
    const startedAt = Date.now();
    if (this.offlineMode || !this.baseUrl) {
      return {
        reachable: false,
        baseUrl: this.baseUrl || DEFAULT_OLLAMA_BASE_URL_HOST,
        models: [],
        activeMainModel: this.getMainModel(),
        activeFastModel: this.fastModel,
        activeEmbedModel: this.embedModel,
        circuitState: this.circuitBreaker.getState(),
        latencyMs: Date.now() - startedAt,
      };
    }

    try {
      const cacheFresh =
        !forceRefresh &&
        this.cachedInstalledModels !== null &&
        Date.now() - this.modelsCachedAt < OLLAMA_HEALTH_CACHE_TTL_MS;
      const models = cacheFresh
        ? [...(this.cachedInstalledModels as string[])]
        : await this.listModels(true);
      const activeMainModel = resolveDefaultMainModel(
        models,
        this.configuredMainModel,
      );
      return {
        reachable: true,
        baseUrl: this.baseUrl,
        models,
        activeMainModel,
        activeFastModel: this.fastModel,
        activeEmbedModel: this.embedModel,
        circuitState: this.circuitBreaker.getState(),
        latencyMs: Date.now() - startedAt,
      };
    } catch {
      return {
        reachable: false,
        baseUrl: this.baseUrl,
        models: [],
        activeMainModel: this.getMainModel(),
        activeFastModel: this.fastModel,
        activeEmbedModel: this.embedModel,
        circuitState: this.circuitBreaker.getState(),
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  /**
   * Pre-loads a model into Ollama memory with a tiny 1-token request so the first real
   * customer message skips the cold-load latency. Fail-soft: never throws.
   */
  public async warmUpModel(model?: string): Promise<OllamaWarmUpResult> {
    const startedAt = Date.now();
    const explicit = model?.trim();
    if (this.offlineMode || !this.baseUrl) {
      return {
        warmed: false,
        model: explicit || this.getChatModel(),
        latencyMs: 0,
      };
    }

    let targetModel = explicit || this.getChatModel();
    try {
      if (!explicit) {
        await this.listModels().catch(() => []);
        targetModel = this.getChatModel();
      }
      await this.assertCatVtonIdle();
      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: targetModel,
          messages: [{ role: 'user', content: 'ok' }],
          stream: false,
          think: false,
          keep_alive: this.keepAlive,
          options: {
            num_predict: 1,
            num_ctx: this.numCtx,
            temperature: 0,
          },
        }),
        signal: AbortSignal.timeout(OLLAMA_WARMUP_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.text().catch(() => '');
        return { warmed: false, model: targetModel, latencyMs: Date.now() - startedAt };
      }
      await response.json().catch(() => null);
      return { warmed: true, model: targetModel, latencyMs: Date.now() - startedAt };
    } catch {
      return { warmed: false, model: targetModel, latencyMs: Date.now() - startedAt };
    }
  }

  private buildDeterministicFallback(
    request: OllamaChatRequest,
    reason: string,
    startedAt: number,
  ): OllamaChatResponse {
    const content =
      request.fallbackText ??
      JSON.stringify({
        mode: 'RULE_BASED_FALLBACK',
        reason,
        summary:
          'He thong Ollama local tam thoi ngoai tuyen — dang su dung che do du phong xac dinh (RuleBasedFallback).',
      });

    const elapsed = Math.max(0, Date.now() - startedAt);
    return {
      content,
      toolCalls: [],
      model: `${request.model ?? this.getMainModel()}:rule-fallback`,
      aiProvider: 'rule_fallback',
      usedFallback: true,
      fallbackReason: reason,
      promptEvalCount: 0,
      evalCount: 0,
      totalDurationMs: elapsed,
      evalDurationMs: 0,
      tokensPerSec: 0,
      latencyMs: elapsed,
      costUsd: 0,
      circuitState: this.circuitBreaker.getState(),
    };
  }

  private async resolveModelForRequest(explicitModel?: string): Promise<string> {
    if (!this.cachedInstalledModels && !this.offlineMode && this.baseUrl) {
      await this.listModels().catch(() => []);
    }
    if (explicitModel && explicitModel.trim()) {
      const installed = this.cachedInstalledModels;
      if (installed && installed.length > 0 && isThinkingOnlyChatModel(explicitModel)) {
        // Thinking-only tags leak untagged reasoning even with think:false -> use instruct chain.
        return resolveFastChatModel(installed, this.fastModel);
      }
      if (
        installed &&
        installed.length > 0 &&
        !hasInstalledModel(installed, explicitModel)
      ) {
        if (hasInstalledModel(installed, this.fastModel) && !isThinkingOnlyChatModel(this.fastModel)) {
          return this.fastModel;
        }
        // Requested tag is not pulled locally: degrade to the best installed fast chat model
        // (instruct -> qwen2.5:3b -> qwen3.5:4b) instead of sending a 404-bound request.
        return resolveFastChatModel(installed, this.fastModel);
      }
      return explicitModel.trim();
    }
    return resolveDefaultMainModel(
      this.cachedInstalledModels ?? undefined,
      this.configuredMainModel,
    );
  }

  public async chat(request: OllamaChatRequest): Promise<OllamaChatResponse> {
    const startedAt = Date.now();
    const allowFallback = request.allowFallback ?? true;

    if (this.offlineMode || !this.baseUrl) {
      if (!allowFallback) {
        throw new Error('OllamaModelClient is configured in offline mode');
      }
      return this.buildDeterministicFallback(
        request,
        'OLLAMA_OFFLINE_MODE',
        startedAt,
      );
    }

    if (this.circuitBreaker.getState() === 'OPEN') {
      if (!allowFallback) {
        const snapshot = this.circuitBreaker.getSnapshot();
        throw new CircuitBreakerOpenError(snapshot.name, snapshot.cooldownMs);
      }
      return this.buildDeterministicFallback(
        request,
        'CIRCUIT_BREAKER_OPEN',
        startedAt,
      );
    }

    try {
      const executeLiveChat = async (): Promise<{
        raw: RawOllamaChatResponse;
        targetModel: string;
      }> => {
        await this.assertCatVtonIdle();
        const targetModel = await this.resolveModelForRequest(request.model);
        const timeoutMs = request.timeoutMs ?? this.timeoutMs;
        const bodyPayload: Record<string, unknown> = {
          model: targetModel,
          messages: normalizeOllamaChatMessages(request.messages),
          stream: false,
          think: request.think ?? false,
          keep_alive: request.keepAlive ?? this.keepAlive,
          options: buildOllamaChatOptions(request, this.numCtx),
        };

        if (request.tools && request.tools.length > 0) {
          bodyPayload.tools = request.tools;
        }
        if (request.jsonSchema) {
          bodyPayload.format = request.jsonSchema;
        } else if (request.format) {
          bodyPayload.format = request.format;
        }

        const raw = await this.circuitBreaker.execute(async () => {
          const fetchSignal = request.signal
            ? AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs);
          const response = await fetch(`${this.baseUrl}/api/chat`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(bodyPayload),
            signal: fetchSignal,
          });

          if (!response.ok) {
            const errText = await response.text().catch(() => '');
            throw new Error(
              `Ollama /api/chat failed (${response.status}): ${errText.slice(0, 200)}`,
            );
          }

          return (await response.json()) as RawOllamaChatResponse;
        });

        return { raw, targetModel };
      };

      const { raw, targetModel } = this.priorityQueue
        ? await this.priorityQueue.enqueue(executeLiveChat, {
            priority: request.priority ?? OllamaRequestPriority.P0_REALTIME_CHAT,
            maxWaitMs: request.queueMaxWaitMs,
            signal: request.signal,
          })
        : await executeLiveChat();

      const rawContent = stripThinkingBlocks(raw.message?.content ?? '');
      let toolCalls: OllamaToolCall[] = Array.isArray(raw.message?.tool_calls)
        ? raw.message.tool_calls
            .map((entry) => normalizeToolCallEntry(entry))
            .filter((tc): tc is OllamaToolCall => tc !== null)
        : [];
      let content = rawContent;

      if (toolCalls.length === 0 && rawContent) {
        const parsedFallback = parseToolCallsFromContent(rawContent);
        if (parsedFallback.toolCalls.length > 0) {
          toolCalls = parsedFallback.toolCalls;
          content = parsedFallback.cleanedContent;
        }
      }

      const latencyMs = Math.max(0, Date.now() - startedAt);
      const promptEvalCount = Math.max(0, Number(raw.prompt_eval_count ?? 0));
      const evalCount = Math.max(0, Number(raw.eval_count ?? 0));
      const totalDurationMs =
        typeof raw.total_duration === 'number' && raw.total_duration > 0
          ? Number((raw.total_duration / 1e6).toFixed(2))
          : latencyMs;
      const evalDurationMs =
        typeof raw.eval_duration === 'number' && raw.eval_duration > 0
          ? Number((raw.eval_duration / 1e6).toFixed(2))
          : 0;
      const durationSec =
        ((raw.eval_duration || raw.total_duration || 0) as number) / 1e9;
      const tokensPerSec =
        evalCount > 0 && durationSec > 0
          ? Number((evalCount / durationSec).toFixed(2))
          : 0;

      return {
        content,
        toolCalls,
        model: raw.model ?? targetModel,
        aiProvider: 'ollama',
        usedFallback: false,
        promptEvalCount,
        evalCount,
        totalDurationMs,
        evalDurationMs,
        tokensPerSec,
        latencyMs,
        costUsd: 0,
        circuitState: this.circuitBreaker.getState(),
      };
    } catch (error) {
      if (!allowFallback) {
        throw error;
      }
      const reason =
        error instanceof CircuitBreakerOpenError
          ? 'CIRCUIT_BREAKER_OPEN'
          : error instanceof OllamaQueueOverloadedError
            ? error.code
            : error instanceof Error
              ? `OLLAMA_ERROR:${error.message}`
              : 'OLLAMA_UNKNOWN_ERROR';
      return this.buildDeterministicFallback(request, reason, startedAt);
    }
  }

  public async *chatStream(
    request: OllamaChatRequest,
  ): AsyncGenerator<OllamaStreamChunk> {
    const startedAt = Date.now();
    if (this.offlineMode || !this.baseUrl || this.circuitBreaker.getState() === 'OPEN') {
      const fallback = this.buildDeterministicFallback(
        request,
        this.circuitBreaker.getState() === 'OPEN'
          ? 'CIRCUIT_BREAKER_OPEN'
          : 'OLLAMA_OFFLINE_MODE',
        startedAt,
      );
      yield {
        delta: fallback.content,
        done: true,
        model: fallback.model,
        promptEvalCount: 0,
        evalCount: 0,
        totalDurationMs: fallback.totalDurationMs,
        evalDurationMs: 0,
        tokensPerSec: 0,
        costUsd: 0,
      };
      return;
    }

    let lease: OllamaQueueLease | null = null;
    try {
      if (this.priorityQueue) {
        lease = await this.priorityQueue.acquire({
          priority: request.priority ?? OllamaRequestPriority.P0_REALTIME_CHAT,
          maxWaitMs: request.queueMaxWaitMs,
          signal: request.signal,
        });
      }
      await this.assertCatVtonIdle();
    } catch (error) {
      lease?.release();
      const allowFallback = request.allowFallback ?? true;
      if (!allowFallback) {
        throw error;
      }
      const reason =
        error instanceof OllamaQueueOverloadedError
          ? error.code
          : error instanceof Error
            ? `OLLAMA_ERROR:${error.message}`
            : 'OLLAMA_UNKNOWN_ERROR';
      const fallback = this.buildDeterministicFallback(request, reason, startedAt);
      yield {
        delta: fallback.content,
        done: true,
        model: fallback.model,
        promptEvalCount: 0,
        evalCount: 0,
        totalDurationMs: fallback.totalDurationMs,
        evalDurationMs: 0,
        tokensPerSec: 0,
        costUsd: 0,
      };
      return;
    }

    try {
      const targetModel = await this.resolveModelForRequest(request.model);
      const timeoutMs = request.timeoutMs ?? this.timeoutMs;
      const bodyPayload: Record<string, unknown> = {
        model: targetModel,
        messages: normalizeOllamaChatMessages(request.messages),
        stream: true,
        think: request.think ?? false,
        keep_alive: request.keepAlive ?? this.keepAlive,
        options: buildOllamaChatOptions(request, this.numCtx),
      };
      if (request.tools && request.tools.length > 0) {
        bodyPayload.tools = request.tools;
      }
      if (request.jsonSchema) {
        bodyPayload.format = request.jsonSchema;
      } else if (request.format) {
        bodyPayload.format = request.format;
      }

      const response = await this.circuitBreaker.execute(async () => {
        const fetchSignal = request.signal
          ? AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs);
        const res = await fetch(`${this.baseUrl}/api/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/x-ndjson',
          },
          body: JSON.stringify(bodyPayload),
          signal: fetchSignal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Ollama streaming /api/chat failed (${res.status})`);
        }
        return res;
      });

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let insideThink = false;
      let thinkBuffer = '';

      const filterStreamDelta = (chunk: string, isDone: boolean): string => {
        if (!chunk && !isDone) return '';
        if (!insideThink && !thinkBuffer && !chunk.includes('<') && !isDone) {
          return chunk;
        }
        thinkBuffer += chunk;
        let output = '';

        while (thinkBuffer.length > 0) {
          if (insideThink) {
            const closeIdx = thinkBuffer.toLowerCase().indexOf('</think>');
            if (closeIdx === -1) {
              // Keep tail in case closing tag is split across chunks
              thinkBuffer = thinkBuffer.slice(-8);
              break;
            }
            thinkBuffer = thinkBuffer.slice(closeIdx + '</think>'.length);
            insideThink = false;
          } else {
            const openIdx = thinkBuffer.toLowerCase().indexOf('<think>');
            if (openIdx !== -1) {
              output += thinkBuffer.slice(0, openIdx);
              thinkBuffer = thinkBuffer.slice(openIdx + '<think>'.length);
              insideThink = true;
            } else if (!isDone && thinkBuffer.includes('<')) {
              const lastLt = thinkBuffer.lastIndexOf('<');
              const tail = thinkBuffer.slice(lastLt).toLowerCase();
              if ('<think>'.startsWith(tail) || '</think>'.startsWith(tail)) {
                output += thinkBuffer.slice(0, lastLt);
                thinkBuffer = thinkBuffer.slice(lastLt);
                break;
              }
              output += thinkBuffer;
              thinkBuffer = '';
            } else {
              output += thinkBuffer;
              thinkBuffer = '';
            }
          }
        }

        if (isDone) {
          thinkBuffer = '';
          insideThink = false;
        }
        return output.replace(/<\/?think>/gi, '');
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            if (line) {
              try {
                const parsed = JSON.parse(line) as RawOllamaChatResponse;
                const toolCalls = Array.isArray(parsed.message?.tool_calls)
                  ? parsed.message.tool_calls
                      .map((entry) => normalizeToolCallEntry(entry))
                      .filter((tc): tc is OllamaToolCall => tc !== null)
                  : undefined;
                const evalCount = Number(parsed.eval_count ?? 0);
                const durationSec =
                  ((parsed.eval_duration || parsed.total_duration || 0) as number) / 1e9;
                const cleanDelta = filterStreamDelta(
                  parsed.message?.content ?? '',
                  Boolean(parsed.done),
                );
                yield {
                  delta: cleanDelta,
                  done: Boolean(parsed.done),
                  ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
                  model: parsed.model ?? targetModel,
                  ...(parsed.done
                    ? {
                        promptEvalCount: Number(parsed.prompt_eval_count ?? 0),
                        evalCount,
                        totalDurationMs:
                          typeof parsed.total_duration === 'number'
                            ? Number((parsed.total_duration / 1e6).toFixed(2))
                            : 0,
                        evalDurationMs:
                          typeof parsed.eval_duration === 'number'
                            ? Number((parsed.eval_duration / 1e6).toFixed(2))
                            : 0,
                        tokensPerSec:
                          evalCount > 0 && durationSec > 0
                            ? Number((evalCount / durationSec).toFixed(2))
                            : 0,
                      }
                    : {}),
                  costUsd: 0,
                };
              } catch {
                // Ignore malformed partial NDJSON lines
              }
            }
            newlineIdx = buffer.indexOf('\n');
          }
        }
      } finally {
        reader.releaseLock();
      }
    } finally {
      lease?.release();
    }
  }
}

// ============================================================================
// 768-dim Deterministic Local Fallback Embedding + OllamaEmbeddingClient
// ============================================================================

function foldVietnameseForEmbedding(input: string): string {
  return foldVietnamese(input)
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fnv1aHash32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const EMBEDDING_DOMAIN_BUCKETS: ReadonlyArray<{
  bucket: number;
  weight: number;
  terms: readonly string[];
}> = [
  { bucket: 0, weight: 2.4, terms: ['doi size', 'rma', '7-14', '14 ngay', 'hoan tra', 'hoan tien', '2 chieu'] },
  { bucket: 1, weight: 2.4, terms: ['15 phut', 'xoa cung', 'rieng tu', 'privacy', 'private-tryon', 'thu do', 'try-on'] },
  { bucket: 2, weight: 2.0, terms: ['bang size', 'so do', 'ao blazer', 'so mi', 'ao thun', 'polo', 'chieu cao', 'can nang', 'nguc', 'vai'] },
  { bucket: 3, weight: 2.0, terms: ['quan tay', 'quan jeans', 'quan short', 'vong eo', 'vong hong', '29', '30', '31', '32', '34'] },
  { bucket: 4, weight: 2.0, terms: ['giay loafer', 'sneaker', 'dep eva', 'nuoc hoa', 'edp', '8ml', '50ml', 'balo', 'vi da'] },
  { bucket: 5, weight: 2.0, terms: ['co gian', 'stretch', 'none', 'light', 'high', 'hieu chinh', 'fit'] },
  { bucket: 6, weight: 2.0, terms: ['lua to tam', 'bao quan lua', 'giat tay', 'organza', 'ph trung tinh'] },
  { bucket: 7, weight: 2.0, terms: ['linen', 'huu co', 'gabardine', 'trench', 'bao quan linen'] },
  { bucket: 8, weight: 2.0, terms: ['merino', 'tweed', 'denim', 'giat kho', 'phoi ngang'] },
  { bucket: 9, weight: 2.0, terms: ['2:3', '3:4', 'alpha', 'flat-lay', '720x1080', '768x1024', 'media pipeline'] },
  { bucket: 10, weight: 2.0, terms: ['nhap_ai', 'nha cung cap', 'supplier', 'partner', 'po draft', 'grn', 'kho'] },
  { bucket: 11, weight: 2.0, terms: ['phoi do', 'combo', 'vietqr', 'hoa toc', 'hop qua', 'mix match'] },
];

export function normalizeL2Vector(
  raw: readonly number[],
  targetDim = DEFAULT_OLLAMA_EMBED_DIM,
): number[] {
  const vec = new Float64Array(targetDim);
  const copyLen = Math.min(raw.length, targetDim);
  let normSq = 0;
  for (let i = 0; i < copyLen; i += 1) {
    const val = Number.isFinite(raw[i]) ? raw[i] : 0;
    vec[i] = val;
    normSq += val * val;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) {
    vec[0] = 1;
    return Array.from(vec);
  }
  const normalized: number[] = new Array(targetDim);
  for (let i = 0; i < targetDim; i += 1) {
    normalized[i] = Number((vec[i] / norm).toFixed(6));
  }
  return normalized;
}

/**
 * Offline deterministic 768-dim L2-normalized embedding fallback used ONLY when
 * local Ollama daemon (`nomic-embed-text`) is unreachable.
 */
export function embedLocalDeterministic768(
  text: string,
  dimension = DEFAULT_OLLAMA_EMBED_DIM,
): number[] {
  const dim = Math.max(16, Math.floor(dimension));
  const vec = new Float64Array(dim);
  const folded = foldVietnameseForEmbedding(text);

  if (!folded) {
    vec[0] = 1;
    return Array.from(vec);
  }

  for (const feature of EMBEDDING_DOMAIN_BUCKETS) {
    for (const term of feature.terms) {
      if (folded.includes(term)) {
        vec[feature.bucket] += feature.weight;
      }
    }
  }

  const reserved = Math.min(16, dim - 1);
  const hashSpace = dim - reserved;
  const tokens = folded.split(' ').filter((t) => t.length >= 2);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const h1 = fnv1aHash32(`w:${tok}`);
    const idx1 = reserved + (h1 % hashSpace);
    const sign1 = (h1 & 1) === 0 ? 1 : -1;
    vec[idx1] += sign1 * 1.4;

    if (i + 1 < tokens.length) {
      const bigram = `${tok}_${tokens[i + 1]}`;
      const h2 = fnv1aHash32(`b:${bigram}`);
      const idx2 = reserved + (h2 % hashSpace);
      const sign2 = (h2 & 1) === 0 ? 1 : -1;
      vec[idx2] += sign2 * 1.6;
    }
  }

  const compact = folded.replace(/\s+/g, '_');
  const maxTrigrams = Math.min(compact.length - 2, 320);
  for (let i = 0; i < maxTrigrams; i += 1) {
    const tri = compact.slice(i, i + 3);
    const h = fnv1aHash32(`t:${tri}`);
    const idx = reserved + (h % hashSpace);
    const sign = (h & 1) === 0 ? 1 : -1;
    vec[idx] += sign * 0.45;
  }

  return normalizeL2Vector(Array.from(vec), dim);
}

interface EmbeddingCacheEntry {
  vector: number[];
  model: string;
  usedFallback: boolean;
  expiresAt: number;
}

export class OllamaEmbeddingClient {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly dimension: number;
  private readonly keepAlive: string;
  private readonly timeoutMs: number;
  private readonly offlineMode: boolean;
  private readonly numGpu: number;
  private readonly cacheMaxEntries: number;
  private readonly cacheTtlMs: number;
  /** In-memory LRU cache keyed by `input.trim()` (Map preserves insertion order = recency). */
  private readonly cache = new Map<string, EmbeddingCacheEntry>();

  constructor(options: OllamaEmbeddingOptions = {}) {
    this.offlineMode = options.offlineMode === true || options.baseUrl === '';
    this.baseUrl = this.offlineMode ? '' : resolveOllamaBaseUrl(options.baseUrl);
    this.model =
      options.model?.trim() ||
      process.env.OLLAMA_EMBED_MODEL?.trim() ||
      DEFAULT_OLLAMA_EMBED_MODEL;
    const envDim = Number(process.env.OLLAMA_EMBED_DIM ?? DEFAULT_OLLAMA_EMBED_DIM);
    this.dimension =
      options.dimension ??
      (Number.isFinite(envDim) && envDim > 0 ? envDim : DEFAULT_OLLAMA_EMBED_DIM);
    this.keepAlive =
      options.keepAlive ?? process.env.OLLAMA_KEEP_ALIVE ?? DEFAULT_OLLAMA_KEEP_ALIVE;
    const envTimeout = Number(
      process.env.OLLAMA_TIMEOUT_MS ?? DEFAULT_OLLAMA_TIMEOUT_MS,
    );
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0
        ? Math.min(envTimeout, 15_000)
        : 10_000);
    const rawEnvGpu = process.env.OLLAMA_EMBED_NUM_GPU?.trim();
    const envGpu = rawEnvGpu ? Number(rawEnvGpu) : Number.NaN;
    this.numGpu =
      typeof options.numGpu === 'number' && Number.isFinite(options.numGpu)
        ? Math.trunc(options.numGpu)
        : Number.isFinite(envGpu)
          ? Math.trunc(envGpu)
          : DEFAULT_OLLAMA_EMBED_NUM_GPU;
    this.cacheMaxEntries = Math.max(
      0,
      Math.trunc(options.cacheMaxEntries ?? OLLAMA_EMBED_CACHE_MAX_ENTRIES),
    );
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? OLLAMA_EMBED_CACHE_TTL_MS);
  }

  public getModel(): string {
    return this.model;
  }

  public getDimension(): number {
    return this.dimension;
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public getNumGpu(): number {
    return this.numGpu;
  }

  public getCacheSize(): number {
    return this.cache.size;
  }

  /** Clears the in-memory LRU embedding cache (useful for tests / model hot-swap). */
  public clearCache(): void {
    this.cache.clear();
  }

  private static cacheKey(input: string): string {
    return typeof input === 'string' ? input.trim() : String(input ?? '').trim();
  }

  private readCache(key: string, now: number): EmbeddingCacheEntry | undefined {
    if (this.cacheMaxEntries === 0) {
      return undefined;
    }
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= now) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh LRU recency
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private writeCache(
    key: string,
    vector: number[],
    model: string,
    usedFallback: boolean,
    now: number,
  ): void {
    if (this.cacheMaxEntries === 0 || this.cacheTtlMs === 0) {
      return;
    }
    this.cache.delete(key);
    this.cache.set(key, {
      vector: [...vector],
      model,
      usedFallback,
      expiresAt: now + this.cacheTtlMs,
    });
    while (this.cache.size > this.cacheMaxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.cache.delete(oldestKey);
    }
  }

  public async embed(input: string): Promise<OllamaEmbeddingResult> {
    const batch = await this.embedBatch([input]);
    return {
      embedding: batch.embeddings[0] ?? embedLocalDeterministic768(input, this.dimension),
      model: batch.model,
      dimension: batch.dimension,
      usedFallback: batch.usedFallback,
      latencyMs: batch.latencyMs,
      costUsd: 0,
    };
  }

  public async embedBatch(
    inputs: readonly string[],
  ): Promise<OllamaBatchEmbeddingResult> {
    const startedAt = Date.now();
    if (inputs.length === 0) {
      return {
        embeddings: [],
        model: this.model,
        dimension: this.dimension,
        usedFallback: false,
        latencyMs: 0,
        costUsd: 0,
      };
    }

    const keys = inputs.map((text) => OllamaEmbeddingClient.cacheKey(text));
    const resolved = new Map<string, EmbeddingCacheEntry>();
    const missKeys: string[] = [];
    const missTexts: string[] = [];
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (resolved.has(key) || missKeys.includes(key)) {
        continue;
      }
      const hit = this.readCache(key, startedAt);
      if (hit) {
        resolved.set(key, hit);
      } else {
        missKeys.push(key);
        missTexts.push(inputs[i]);
      }
    }

    let missModel: string | undefined;
    let missUsedFallback = false;

    if (missKeys.length > 0) {
      const computed = await this.computeEmbeddings(missTexts);
      missModel = computed.model;
      missUsedFallback = computed.usedFallback;
      const now = Date.now();
      for (let i = 0; i < missKeys.length; i += 1) {
        const entry: EmbeddingCacheEntry = {
          vector: computed.embeddings[i],
          model: computed.model,
          usedFallback: computed.usedFallback,
          expiresAt: now + this.cacheTtlMs,
        };
        resolved.set(missKeys[i], entry);
        if (computed.cacheable) {
          this.writeCache(missKeys[i], entry.vector, entry.model, entry.usedFallback, now);
        }
      }
    }

    const entries = keys.map((key) => resolved.get(key) as EmbeddingCacheEntry);
    const usedFallback = missUsedFallback || entries.some((e) => e.usedFallback);
    const model = missModel ?? entries[0]?.model ?? this.model;

    return {
      embeddings: entries.map((e) => [...e.vector]),
      model,
      dimension: this.dimension,
      usedFallback,
      latencyMs: Date.now() - startedAt,
      costUsd: 0,
    };
  }

  private async computeEmbeddings(inputs: readonly string[]): Promise<{
    embeddings: number[][];
    model: string;
    usedFallback: boolean;
    cacheable: boolean;
  }> {
    if (this.offlineMode || !this.baseUrl) {
      return {
        embeddings: inputs.map((text) =>
          embedLocalDeterministic768(text, this.dimension),
        ),
        model: `${this.model}:offline-deterministic-768`,
        usedFallback: true,
        // Deterministic offline vectors are stable -> safe to cache
        cacheable: true,
      };
    }

    try {
      const response = await fetch(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          input: inputs.length === 1 ? inputs[0] : inputs,
          keep_alive: this.keepAlive,
          options: { num_gpu: this.numGpu },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Ollama /api/embed returned HTTP ${response.status}`);
      }

      const data = (await response.json()) as {
        model?: string;
        embeddings?: number[][];
        embedding?: number[];
      };

      const rawVectors: number[][] = Array.isArray(data.embeddings)
        ? data.embeddings
        : Array.isArray(data.embedding)
          ? [data.embedding]
          : [];

      if (rawVectors.length !== inputs.length) {
        throw new Error(
          `Ollama /api/embed returned ${rawVectors.length} vectors for ${inputs.length} inputs`,
        );
      }

      return {
        embeddings: rawVectors.map((vec) => normalizeL2Vector(vec, this.dimension)),
        model: data.model ?? this.model,
        usedFallback: false,
        cacheable: true,
      };
    } catch {
      // Transient live failure: serve deterministic fallback but do NOT cache it,
      // so the next call retries the live Ollama embedder.
      return {
        embeddings: inputs.map((text) =>
          embedLocalDeterministic768(text, this.dimension),
        ),
        model: `${this.model}:offline-deterministic-768`,
        usedFallback: true,
        cacheable: false,
      };
    }
  }
}
