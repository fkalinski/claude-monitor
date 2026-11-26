import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TokenUsage } from "../types.js";
import { calculateCost, computeCacheMetrics } from "../pricing.js";
import type { ProviderDiscoverySpi } from "./index.js";

/** Default Antigravity brain directory derived from `os.homedir()`. */
export function defaultAntigravityBrainDir(): string {
  return path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

export type AntigravityQuotaStatus = "ok" | "warning" | "exhausted";

export interface AntigravityQuotaSignal {
  pool: string;
  status: AntigravityQuotaStatus;
  remainingPct?: number;
  remainingTokens?: number;
  limitTokens?: number;
  timestamp: number;
  message?: string;
}

export interface AntigravityTokenEvent {
  conversationId: string;
  filePath: string;
  requestId: string;
  stepIndex: number;
  timestamp: number;
  source: string;
  type: string;
  status: string;
  model: string;
  provider: string;
  epicId: string;
  waveId: string;
  sliceId: string;
  agentName: string;
  quotaPool: string;
  tokens: TokenUsage;
  thoughtsTokens: number;
  costUsd: number;
  isCompaction: boolean;
  quotaSignal?: AntigravityQuotaSignal;
}

export interface AntigravityConversationMetadata {
  conversationId: string;
  epicId: string;
  waveId: string;
  sliceId: string;
  agentName: string;
  quotaPool: string;
  budgetUsd?: number;
  quotaSignals: AntigravityQuotaSignal[];
}

export interface AntigravityConversationSummary {
  conversationId: string;
  filePath: string;
  epicId: string;
  waveId: string;
  sliceId: string;
  agentName: string;
  quotaPool: string;
  models: string[];
  tokens: TokenUsage;
  thoughtsTokens: number;
  costUsd: number;
  cacheHitRate: number;
  turnCount: number;
  compactionCount: number;
  errorCount: number;
  firstTimestamp: number;
  lastTimestamp: number;
  quotaStatus: AntigravityQuotaStatus;
  quotaSignals: AntigravityQuotaSignal[];
}

export interface EpicWaveTelemetryBucket {
  key: string;
  epicId: string;
  waveId: string;
  tokens: TokenUsage;
  thoughtsTokens: number;
  costUsd: number;
  cacheHitRate: number;
  turnCount: number;
  compactionCount: number;
  errorCount: number;
  models: string[];
  conversationIds: string[];
  quotaPools: string[];
  quotaStatus: AntigravityQuotaStatus;
  budgetUsd: number | null;
  budgetRemainingUsd: number | null;
  overBudget: boolean;
}

export interface EpicWaveBudgetOptions {
  budgetsByEpic?: Record<string, number>;
  budgetsByWave?: Record<string, number>;
  defaultBudgetUsd?: number;
}

export interface AntigravityTelemetrySnapshot {
  baseDir: string;
  scannedAt: number;
  conversations: AntigravityConversationSummary[];
  byEpic: Record<string, EpicWaveTelemetryBucket>;
  byWave: Record<string, EpicWaveTelemetryBucket>;
  byEpicWave: Record<string, EpicWaveTelemetryBucket>;
  byModel: Record<string, { tokens: TokenUsage; costUsd: number; turnCount: number }>;
  totals: {
    conversations: number;
    turns: number;
    compactions: number;
    errors: number;
    tokens: TokenUsage;
    thoughtsTokens: number;
    costUsd: number;
    cacheHitRate: number;
  };
  quotaSignals: AntigravityQuotaSignal[];
}

export interface AntigravityAdapterOptions {
  baseDir?: string;
}

export interface AntigravityCollectOptions extends EpicWaveBudgetOptions {
  conversationIds?: readonly string[];
  epicId?: string;
  waveId?: string;
}

export interface AntigravityParseContext {
  conversationId: string;
  filePath: string;
  defaultEpicId?: string;
  defaultWaveId?: string;
  defaultSliceId?: string;
  defaultAgentName?: string;
  defaultQuotaPool?: string;
  fallbackModel?: string;
}

function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function numOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

function parseTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function inferProviderFromModel(model: string): string {
  const lower = model.toLowerCase();
  if (lower.startsWith("bedrock/")) return "bedrock";
  if (lower.startsWith("vertex/")) return "vertex";
  if (lower.startsWith("claude")) return "anthropic";
  if (lower.startsWith("gpt-") || lower.startsWith("o3") || lower.startsWith("o4") || lower.startsWith("codex-")) {
    return "openai";
  }
  return "antigravity";
}

function inferQuotaPool(model: string, explicitPool: string): string {
  if (explicitPool) return explicitPool;
  const lower = model.toLowerCase();
  if (lower.includes("carbon")) return "antigravity-carbon";
  if (lower.includes("neon")) return "antigravity-neon";
  if (lower.includes("hydrogen")) return "antigravity-hydrogen";
  if (lower.includes("gemini")) return "antigravity-gemini";
  if (lower.startsWith("bedrock/")) return "bedrock-enterprise";
  if (lower.includes("claude")) return "anthropic-claude";
  if (lower) return `provider-${inferProviderFromModel(lower)}`;
  return "antigravity-default";
}

function extractQuotaSignalFromText(
  text: string,
  defaultPool: string,
  timestamp: number
): AntigravityQuotaSignal | undefined {
  const lower = text.toLowerCase();
  const hasQuotaKeyword =
    lower.includes("[quota]") ||
    lower.includes("quota exhausted") ||
    lower.includes("quota limit") ||
    lower.includes("capacity limit") ||
    lower.includes("low-quota");

  if (!hasQuotaKeyword) return undefined;

  let status: AntigravityQuotaStatus = "warning";
  if (
    lower.includes("exhausted") ||
    lower.includes("out of quota") ||
    lower.includes("0% remaining") ||
    lower.includes("quota exceeded")
  ) {
    status = "exhausted";
  }

  const pctMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
  const remainingPct = pctMatch ? Math.min(100, Math.max(0, Number(pctMatch[1]))) : undefined;
  const poolMatch = text.match(/(?:pool|quota_pool)\s*[:=]\s*([a-zA-Z0-9_.-]+)/i);

  return {
    pool: poolMatch?.[1] ?? defaultPool,
    status,
    remainingPct,
    timestamp,
    message: text.slice(0, 200),
  };
}

function extractExplicitQuotaSignal(
  raw: Record<string, unknown>,
  defaultPool: string,
  timestamp: number
): AntigravityQuotaSignal | undefined {
  const q = raw.quota;
  if (q && typeof q === "object" && !Array.isArray(q)) {
    const qObj = q as Record<string, unknown>;
    const pool = nonEmptyString(qObj.pool ?? qObj.quotaPool ?? qObj.quota_pool) || defaultPool;
    const rawStatus = nonEmptyString(qObj.status).toLowerCase();
    const exhausted = qObj.exhausted === true || rawStatus === "exhausted" || qObj.remainingPct === 0 || qObj.remainingTokens === 0;
    const remainingPct =
      typeof qObj.remainingPct === "number" && Number.isFinite(qObj.remainingPct)
        ? Math.min(100, Math.max(0, qObj.remainingPct))
        : typeof qObj.remainingTokens === "number" &&
            typeof qObj.limitTokens === "number" &&
            qObj.limitTokens > 0
          ? Math.min(100, Math.max(0, (qObj.remainingTokens / qObj.limitTokens) * 100))
          : undefined;
    const status: AntigravityQuotaStatus = exhausted
      ? "exhausted"
      : rawStatus === "warning" || rawStatus === "low" || (remainingPct !== undefined && remainingPct <= 20)
        ? "warning"
        : "ok";
    return {
      pool,
      status,
      remainingPct,
      remainingTokens: typeof qObj.remainingTokens === "number" ? qObj.remainingTokens : undefined,
      limitTokens: typeof qObj.limitTokens === "number" ? qObj.limitTokens : undefined,
      timestamp,
      message: nonEmptyString(qObj.message) || undefined,
    };
  }

  const textCandidate = nonEmptyString(raw.content) || nonEmptyString(raw.error);
  if (textCandidate) {
    return extractQuotaSignalFromText(textCandidate, defaultPool, timestamp);
  }
  return undefined;
}

function extractTokensFromRecord(raw: Record<string, unknown>): {
  tokens: TokenUsage;
  thoughtsTokens: number;
  hasUsage: boolean;
} {
  // 1. Direct Antigravity transcript.jsonl fields
  if (
    raw.input_tokens !== undefined ||
    raw.output_tokens !== undefined ||
    raw.cache_read_tokens !== undefined ||
    raw.cache_write_tokens !== undefined
  ) {
    return {
      tokens: {
        input: numOrZero(raw.input_tokens),
        output: numOrZero(raw.output_tokens),
        cacheRead: numOrZero(raw.cache_read_tokens),
        cacheCreate: numOrZero(raw.cache_write_tokens ?? raw.cache_creation_input_tokens),
      },
      thoughtsTokens: numOrZero(raw.thoughts_tokens ?? raw.thinking_tokens),
      hasUsage: true,
    };
  }

  // 2. Gemini usageMetadata (on root or message)
  const meta =
    (raw.usageMetadata as Record<string, unknown> | undefined) ??
    ((raw.message as Record<string, unknown> | undefined)?.usageMetadata as Record<string, unknown> | undefined);
  if (meta && typeof meta === "object") {
    const cached = numOrZero(meta.cachedContentTokenCount ?? meta.cached);
    const promptTotal = numOrZero(meta.promptTokenCount ?? meta.prompt);
    const uncached = Math.max(0, promptTotal - cached);
    const candidates = numOrZero(meta.candidatesTokenCount ?? meta.candidates);
    const thoughts = numOrZero(meta.thoughtsTokenCount ?? meta.thoughts);
    return {
      tokens: {
        input: uncached,
        output: candidates + thoughts,
        cacheRead: cached,
        cacheCreate: 0,
      },
      thoughtsTokens: thoughts,
      hasUsage: true,
    };
  }

  // 3. Generic usage object (on root or message)
  const usage =
    (raw.usage as Record<string, unknown> | undefined) ??
    ((raw.message as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined);
  if (usage && typeof usage === "object") {
    return {
      tokens: {
        input: numOrZero(usage.input_tokens ?? usage.prompt_tokens ?? usage.input),
        output: numOrZero(usage.output_tokens ?? usage.completion_tokens ?? usage.output),
        cacheRead: numOrZero(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cached_tokens ?? usage.cacheRead),
        cacheCreate: numOrZero(usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? usage.cacheCreate),
      },
      thoughtsTokens: numOrZero(usage.thoughts_tokens ?? usage.reasoning_tokens),
      hasUsage: true,
    };
  }

  return { tokens: emptyUsage(), thoughtsTokens: 0, hasUsage: false };
}

function inferTagsFromText(text: string): Partial<AntigravityConversationMetadata> {
  const result: Partial<AntigravityConversationMetadata> = {};
  const assignMatch = text.match(/recorded on the board as #\d+ for @([a-z0-9_-]+)/i);
  if (assignMatch?.[1]) result.agentName = assignMatch[1];

  const epicExplicit = text.match(/\bepic(?:Id|_id)?\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
  if (epicExplicit?.[1]) result.epicId = epicExplicit[1];

  const waveExplicit = text.match(/\bwave(?:Id|_id)?\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
  if (waveExplicit?.[1]) {
    result.waveId = waveExplicit[1];
  } else {
    const waveSlice = text.match(/\b(W\d+[a-z]?)\b/);
    if (waveSlice?.[1]) result.waveId = waveSlice[1];
  }

  const sliceExplicit = text.match(/\bslice(?:Id|_id)?\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
  if (sliceExplicit?.[1]) {
    result.sliceId = sliceExplicit[1];
  } else {
    const fbMatch = text.match(/\b(FB-[A-Z0-9]+-\d+)\b/);
    if (fbMatch?.[1]) result.sliceId = fbMatch[1];
  }

  const poolExplicit = text.match(/\b(?:quotaPool|quota_pool)\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
  if (poolExplicit?.[1]) result.quotaPool = poolExplicit[1];

  return result;
}

function inferConversationIdFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const brainMatch = normalized.match(/\/([^/]+)\/\.system_generated\/logs\/[^/]+$/);
  if (brainMatch?.[1]) return brainMatch[1];
  const parentName = path.basename(path.dirname(filePath));
  if (parentName && parentName !== "." && parentName !== "logs") return parentName;
  return path.basename(filePath, path.extname(filePath));
}

function resolveConversationDirFromFile(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.includes("/.system_generated/logs/")) {
    return path.resolve(path.dirname(filePath), "..", "..");
  }
  return path.dirname(filePath);
}

function loadConversationMetadata(conversationDir: string, conversationId: string): AntigravityConversationMetadata {
  const meta: AntigravityConversationMetadata = {
    conversationId,
    epicId: "",
    waveId: "",
    sliceId: "",
    agentName: "",
    quotaPool: "",
    quotaSignals: [],
  };

  for (const candidate of ["trajectory-meta.json", "epic.json", "meta.json", "quota.json"]) {
    const metaPath = path.join(conversationDir, candidate);
    try {
      if (!fs.existsSync(metaPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      meta.epicId ||= nonEmptyString(parsed.epicId ?? parsed.epic_id ?? parsed.epic);
      meta.waveId ||= nonEmptyString(parsed.waveId ?? parsed.wave_id ?? parsed.wave);
      meta.sliceId ||= nonEmptyString(parsed.sliceId ?? parsed.slice_id ?? parsed.slice);
      meta.agentName ||= nonEmptyString(parsed.agentName ?? parsed.agent_name ?? parsed.agent ?? parsed.role);
      meta.quotaPool ||= nonEmptyString(parsed.quotaPool ?? parsed.quota_pool ?? parsed.pool);
      if (typeof parsed.budgetUsd === "number" && Number.isFinite(parsed.budgetUsd)) {
        meta.budgetUsd = parsed.budgetUsd;
      }
      const sig = extractExplicitQuotaSignal(parsed, meta.quotaPool || "antigravity-default", Date.now());
      if (sig) meta.quotaSignals.push(sig);
    } catch {
      // Ignore malformed sidecar file
    }
  }

  const msgsDir = path.join(conversationDir, ".system_generated", "messages");
  try {
    if (fs.existsSync(msgsDir)) {
      const msgFiles = fs.readdirSync(msgsDir).filter((f) => f.endsWith(".json")).sort();
      for (const file of msgFiles) {
        try {
          const msg = JSON.parse(fs.readFileSync(path.join(msgsDir, file), "utf8")) as Record<string, unknown>;
          const content = nonEmptyString(msg.content);
          const ts = parseTimestamp(msg.timestamp);
          if (content) {
            const inferred = inferTagsFromText(content);
            meta.agentName ||= inferred.agentName ?? "";
            meta.epicId ||= inferred.epicId ?? "";
            meta.waveId ||= inferred.waveId ?? "";
            meta.sliceId ||= inferred.sliceId ?? "";
            meta.quotaPool ||= inferred.quotaPool ?? "";
            const sig = extractQuotaSignalFromText(content, meta.quotaPool || "antigravity-default", ts);
            if (sig) meta.quotaSignals.push(sig);
          }
        } catch {
          // Skip malformed message file
        }
      }
    }
  } catch {
    // Ignore unreadable messages dir
  }

  return meta;
}

/** Parses one JSONL line from an Antigravity transcript/trajectory file. */
export function parseAntigravityTranscriptLine(
  rawLine: string,
  context: AntigravityParseContext
): AntigravityTokenEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const rec = parsed as Record<string, unknown>;
  const type = nonEmptyString(rec.type) || "GENERIC";
  const source = nonEmptyString(rec.source) || "MODEL";
  const status = nonEmptyString(rec.status) || "DONE";
  const stepIndex = typeof rec.step_index === "number" ? rec.step_index : typeof rec.stepIndex === "number" ? rec.stepIndex : -1;
  const timestamp = parseTimestamp(rec.created_at ?? rec.timestamp);
  const { tokens, thoughtsTokens, hasUsage } = extractTokensFromRecord(rec);
  const isCompaction = type === "CHECKPOINT" || rec.isCompaction === true;

  const explicitModel = nonEmptyString(rec.model ?? (rec.message as Record<string, unknown> | undefined)?.model);
  const model = explicitModel || (hasUsage ? context.fallbackModel ?? "" : "");
  const provider = nonEmptyString(rec.provider) || (model ? inferProviderFromModel(model) : "antigravity");

  const textBody = nonEmptyString(rec.content) || nonEmptyString(rec.error);
  const textTags = textBody ? inferTagsFromText(textBody) : {};

  const epicId =
    nonEmptyString(rec.epicId ?? rec.epic_id ?? rec.epic) ||
    textTags.epicId ||
    context.defaultEpicId ||
    "unassigned";
  const waveId =
    nonEmptyString(rec.waveId ?? rec.wave_id ?? rec.wave) ||
    textTags.waveId ||
    context.defaultWaveId ||
    "unassigned";
  const sliceId =
    nonEmptyString(rec.sliceId ?? rec.slice_id ?? rec.slice) ||
    textTags.sliceId ||
    context.defaultSliceId ||
    "";
  const agentName =
    nonEmptyString(rec.agentName ?? rec.agent_name ?? rec.agent ?? rec.role) ||
    textTags.agentName ||
    context.defaultAgentName ||
    "";
  const quotaPool = inferQuotaPool(
    model,
    nonEmptyString(rec.quotaPool ?? rec.quota_pool ?? rec.pool) ||
      textTags.quotaPool ||
      context.defaultQuotaPool ||
      ""
  );

  const quotaSignal = extractExplicitQuotaSignal(rec, quotaPool, timestamp);
  const hasError = status === "ERROR" || Boolean(rec.error);

  if (!hasUsage && !quotaSignal && !hasError) {
    return null;
  }

  const requestId =
    nonEmptyString(rec.requestId ?? rec.request_id ?? rec.id) ||
    `${context.conversationId}:${stepIndex >= 0 ? stepIndex : timestamp}:${type}`;

  const explicitCost = typeof rec.costUsd === "number" && Number.isFinite(rec.costUsd) ? rec.costUsd : null;
  const costUsd = explicitCost !== null ? explicitCost : hasUsage ? calculateCost(tokens, model) : 0;

  return {
    conversationId: context.conversationId,
    filePath: context.filePath,
    requestId,
    stepIndex,
    timestamp,
    source,
    type,
    status,
    model,
    provider,
    epicId,
    waveId,
    sliceId,
    agentName,
    quotaPool,
    tokens,
    thoughtsTokens,
    costUsd: roundUsd(costUsd),
    isCompaction,
    ...(quotaSignal ? { quotaSignal } : {}),
  };
}

function worstQuotaStatus(a: AntigravityQuotaStatus, b: AntigravityQuotaStatus): AntigravityQuotaStatus {
  const rank: Record<AntigravityQuotaStatus, number> = { ok: 0, warning: 1, exhausted: 2 };
  return rank[b] > rank[a] ? b : a;
}

function buildBucket(
  key: string,
  epicId: string,
  waveId: string,
  events: readonly AntigravityTokenEvent[],
  budgetUsd: number | null
): EpicWaveTelemetryBucket {
  const tokens = emptyUsage();
  let thoughtsTokens = 0;
  let costUsd = 0;
  let turnCount = 0;
  let compactionCount = 0;
  let errorCount = 0;
  let quotaStatus: AntigravityQuotaStatus = "ok";
  const models = new Set<string>();
  const conversationIds = new Set<string>();
  const quotaPools = new Set<string>();

  for (const ev of events) {
    tokens.input += ev.tokens.input;
    tokens.output += ev.tokens.output;
    tokens.cacheRead += ev.tokens.cacheRead;
    tokens.cacheCreate += ev.tokens.cacheCreate;
    thoughtsTokens += ev.thoughtsTokens;
    costUsd += ev.costUsd;
    if (ev.isCompaction) compactionCount += 1;
    else if (ev.tokens.input + ev.tokens.output + ev.tokens.cacheRead > 0) turnCount += 1;
    if (ev.status === "ERROR") errorCount += 1;
    if (ev.model) models.add(ev.model);
    if (ev.conversationId) conversationIds.add(ev.conversationId);
    if (ev.quotaPool) quotaPools.add(ev.quotaPool);
    if (ev.quotaSignal) quotaStatus = worstQuotaStatus(quotaStatus, ev.quotaSignal.status);
  }

  const roundedCost = roundUsd(costUsd);
  const dominantModel = models.values().next().value ?? "";
  const { hitRate } = computeCacheMetrics(tokens, dominantModel);
  const budgetRemainingUsd = budgetUsd !== null ? roundUsd(budgetUsd - roundedCost) : null;

  return {
    key,
    epicId,
    waveId,
    tokens,
    thoughtsTokens,
    costUsd: roundedCost,
    cacheHitRate: hitRate,
    turnCount,
    compactionCount,
    errorCount,
    models: Array.from(models).sort(),
    conversationIds: Array.from(conversationIds).sort(),
    quotaPools: Array.from(quotaPools).sort(),
    quotaStatus,
    budgetUsd,
    budgetRemainingUsd,
    overBudget: budgetUsd !== null ? roundedCost > budgetUsd : false,
  };
}

/** Aggregates normalized Antigravity events into per-epic, per-wave, and per-(epic,wave) rollups. */
export function aggregateEpicWaveTelemetry(
  events: readonly AntigravityTokenEvent[],
  budgets: EpicWaveBudgetOptions = {}
): EpicWaveRollup {
  const byEpicEvents = new Map<string, AntigravityTokenEvent[]>();
  const byWaveEvents = new Map<string, AntigravityTokenEvent[]>();
  const byEpicWaveEvents = new Map<string, AntigravityTokenEvent[]>();

  for (const ev of events) {
    const epicKey = ev.epicId || "unassigned";
    const waveKey = ev.waveId || "unassigned";
    const comboKey = `${epicKey}::${waveKey}`;

    const eList = byEpicEvents.get(epicKey);
    if (eList) eList.push(ev);
    else byEpicEvents.set(epicKey, [ev]);

    const wList = byWaveEvents.get(waveKey);
    if (wList) wList.push(ev);
    else byWaveEvents.set(waveKey, [ev]);

    const cList = byEpicWaveEvents.get(comboKey);
    if (cList) cList.push(ev);
    else byEpicWaveEvents.set(comboKey, [ev]);
  }

  const byEpic: Record<string, EpicWaveTelemetryBucket> = {};
  for (const [epicId, list] of byEpicEvents) {
    const budget = budgets.budgetsByEpic?.[epicId] ?? budgets.defaultBudgetUsd ?? null;
    byEpic[epicId] = buildBucket(epicId, epicId, "*", list, budget);
  }

  const byWave: Record<string, EpicWaveTelemetryBucket> = {};
  for (const [waveId, list] of byWaveEvents) {
    const budget = budgets.budgetsByWave?.[waveId] ?? budgets.defaultBudgetUsd ?? null;
    byWave[waveId] = buildBucket(waveId, "*", waveId, list, budget);
  }

  const byEpicWave: Record<string, EpicWaveTelemetryBucket> = {};
  for (const [comboKey, list] of byEpicWaveEvents) {
    const first = list[0]!;
    const budget =
      budgets.budgetsByWave?.[first.waveId] ??
      budgets.budgetsByEpic?.[first.epicId] ??
      budgets.defaultBudgetUsd ??
      null;
    byEpicWave[comboKey] = buildBucket(comboKey, first.epicId, first.waveId, list, budget);
  }

  return { byEpic, byWave, byEpicWave };
}

export interface EpicWaveRollup {
  byEpic: Record<string, EpicWaveTelemetryBucket>;
  byWave: Record<string, EpicWaveTelemetryBucket>;
  byEpicWave: Record<string, EpicWaveTelemetryBucket>;
}

/**
 * Pure-Node Ring-0 Antigravity brain/trajectory provider adapter (`FB-CLAUDE-004`).
 * Implements `ProviderDiscoverySpi` over `<baseDir>/<conversationId>/.system_generated/logs/transcript*.jsonl`.
 */
export class AntigravityProviderAdapter implements ProviderDiscoverySpi {
  readonly id = "antigravity";
  readonly baseDir: string;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.baseDir = options.baseDir ? path.resolve(options.baseDir) : defaultAntigravityBrainDir();
  }

  async discoverSessionFiles(): Promise<string[]> {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.baseDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const discovered: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(this.baseDir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        discovered.push(fullPath);
        continue;
      }
      if (!entry.isDirectory()) continue;

      const candidates = [
        path.join(fullPath, ".system_generated", "logs", "transcript.jsonl"),
        path.join(fullPath, ".system_generated", "logs", "transcript_full.jsonl"),
        path.join(fullPath, "trajectory.jsonl"),
        path.join(fullPath, "events.jsonl"),
      ];

      for (const candidate of candidates) {
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            discovered.push(candidate);
            break;
          }
        } catch {
          // Ignore inaccessible file
        }
      }
    }

    discovered.sort();
    return discovered;
  }

  async parseTokenEvents(filePath: string): Promise<AntigravityTokenEvent[]> {
    let rawContent: string;
    try {
      rawContent = fs.readFileSync(filePath, "utf8");
    } catch {
      return [];
    }

    const conversationId = inferConversationIdFromPath(filePath);
    const convDir = resolveConversationDirFromFile(filePath);
    const meta = convDir ? loadConversationMetadata(convDir, conversationId) : null;

    let currentEpicId = meta?.epicId ?? "";
    let currentWaveId = meta?.waveId ?? "";
    let currentSliceId = meta?.sliceId ?? "";
    let currentAgentName = meta?.agentName ?? "";
    let currentQuotaPool = meta?.quotaPool ?? "";
    let lastModel = "";

    const events: AntigravityTokenEvent[] = [];
    const seenRequestIds = new Set<string>();

    for (const rawLine of rawContent.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      // Capture conversation-level context from USER_INPUT / SYSTEM_MESSAGE lines even without token counts
      try {
        const probe = JSON.parse(trimmed) as Record<string, unknown>;
        if (probe && typeof probe === "object") {
          currentEpicId = nonEmptyString(probe.epicId ?? probe.epic_id ?? probe.epic) || currentEpicId;
          currentWaveId = nonEmptyString(probe.waveId ?? probe.wave_id ?? probe.wave) || currentWaveId;
          currentSliceId = nonEmptyString(probe.sliceId ?? probe.slice_id ?? probe.slice) || currentSliceId;
          currentAgentName = nonEmptyString(probe.agentName ?? probe.agent_name ?? probe.agent) || currentAgentName;
          currentQuotaPool = nonEmptyString(probe.quotaPool ?? probe.quota_pool ?? probe.pool) || currentQuotaPool;

          const body = nonEmptyString(probe.content);
          if (body) {
            const tags = inferTagsFromText(body);
            currentEpicId = currentEpicId || tags.epicId || "";
            currentWaveId = currentWaveId || tags.waveId || "";
            currentSliceId = currentSliceId || tags.sliceId || "";
            currentAgentName = currentAgentName || tags.agentName || "";
            currentQuotaPool = currentQuotaPool || tags.quotaPool || "";
          }
        }
      } catch {
        continue;
      }

      const event = parseAntigravityTranscriptLine(trimmed, {
        conversationId,
        filePath,
        defaultEpicId: currentEpicId || "unassigned",
        defaultWaveId: currentWaveId || "unassigned",
        defaultSliceId: currentSliceId,
        defaultAgentName: currentAgentName,
        defaultQuotaPool: currentQuotaPool,
        fallbackModel: lastModel,
      });
      if (!event) continue;

      if (event.model && !event.isCompaction) {
        lastModel = event.model;
      }
      if (seenRequestIds.has(event.requestId)) continue;
      seenRequestIds.add(event.requestId);
      events.push(event);
    }

    return events;
  }

  async summarizeConversation(conversationDirOrFile: string): Promise<AntigravityConversationSummary | null> {
    let filePath = conversationDirOrFile;
    try {
      if (fs.existsSync(conversationDirOrFile) && fs.statSync(conversationDirOrFile).isDirectory()) {
        const candidates = [
          path.join(conversationDirOrFile, ".system_generated", "logs", "transcript.jsonl"),
          path.join(conversationDirOrFile, ".system_generated", "logs", "transcript_full.jsonl"),
          path.join(conversationDirOrFile, "transcript.jsonl"),
          path.join(conversationDirOrFile, "transcript_full.jsonl"),
          path.join(conversationDirOrFile, "trajectory.jsonl"),
          path.join(conversationDirOrFile, "events.jsonl"),
        ];
        const found = candidates.find((p) => fs.existsSync(p));
        if (!found) return null;
        filePath = found;
      }
    } catch {
      return null;
    }

    const conversationId = inferConversationIdFromPath(filePath);
    const convDir = resolveConversationDirFromFile(filePath);
    const meta = convDir ? loadConversationMetadata(convDir, conversationId) : null;
    const events = await this.parseTokenEvents(filePath);

    if (events.length === 0 && (!meta || meta.quotaSignals.length === 0)) {
      return null;
    }

    const tokens = emptyUsage();
    let thoughtsTokens = 0;
    let costUsd = 0;
    let turnCount = 0;
    let compactionCount = 0;
    let errorCount = 0;
    let firstTimestamp = Number.POSITIVE_INFINITY;
    let lastTimestamp = 0;
    let quotaStatus: AntigravityQuotaStatus = "ok";
    const models = new Set<string>();
    const quotaSignals: AntigravityQuotaSignal[] = [...(meta?.quotaSignals ?? [])];
    for (const sig of quotaSignals) {
      quotaStatus = worstQuotaStatus(quotaStatus, sig.status);
    }

    for (const ev of events) {
      tokens.input += ev.tokens.input;
      tokens.output += ev.tokens.output;
      tokens.cacheRead += ev.tokens.cacheRead;
      tokens.cacheCreate += ev.tokens.cacheCreate;
      thoughtsTokens += ev.thoughtsTokens;
      costUsd += ev.costUsd;
      if (ev.isCompaction) compactionCount += 1;
      else if (ev.tokens.input + ev.tokens.output + ev.tokens.cacheRead > 0) turnCount += 1;
      if (ev.status === "ERROR") errorCount += 1;
      if (ev.model) models.add(ev.model);
      if (ev.timestamp < firstTimestamp) firstTimestamp = ev.timestamp;
      if (ev.timestamp > lastTimestamp) lastTimestamp = ev.timestamp;
      if (ev.quotaSignal) {
        quotaSignals.push(ev.quotaSignal);
        quotaStatus = worstQuotaStatus(quotaStatus, ev.quotaSignal.status);
      }
    }

    const firstEvent = events[0];
    const dominantModel = models.values().next().value ?? "";
    const { hitRate } = computeCacheMetrics(tokens, dominantModel);

    return {
      conversationId,
      filePath,
      epicId: firstEvent?.epicId || meta?.epicId || "unassigned",
      waveId: firstEvent?.waveId || meta?.waveId || "unassigned",
      sliceId: firstEvent?.sliceId || meta?.sliceId || "",
      agentName: firstEvent?.agentName || meta?.agentName || "",
      quotaPool: firstEvent?.quotaPool || meta?.quotaPool || "antigravity-default",
      models: Array.from(models).sort(),
      tokens,
      thoughtsTokens,
      costUsd: roundUsd(costUsd),
      cacheHitRate: hitRate,
      turnCount,
      compactionCount,
      errorCount,
      firstTimestamp: Number.isFinite(firstTimestamp) ? firstTimestamp : 0,
      lastTimestamp,
      quotaStatus,
      quotaSignals,
    };
  }

  async collectTelemetry(options: AntigravityCollectOptions = {}): Promise<AntigravityTelemetrySnapshot> {
    const files = await this.discoverSessionFiles();
    const convFilter = options.conversationIds ? new Set(options.conversationIds) : null;

    const allEvents: AntigravityTokenEvent[] = [];
    const conversations: AntigravityConversationSummary[] = [];
    const quotaSignals: AntigravityQuotaSignal[] = [];

    for (const filePath of files) {
      const convId = inferConversationIdFromPath(filePath);
      if (convFilter && !convFilter.has(convId)) continue;

      const summary = await this.summarizeConversation(filePath);
      if (!summary) continue;
      if (options.epicId && summary.epicId !== options.epicId) continue;
      if (options.waveId && summary.waveId !== options.waveId) continue;

      conversations.push(summary);
      quotaSignals.push(...summary.quotaSignals);

      const events = await this.parseTokenEvents(filePath);
      for (const ev of events) {
        if (options.epicId && ev.epicId !== options.epicId) continue;
        if (options.waveId && ev.waveId !== options.waveId) continue;
        allEvents.push(ev);
      }
    }

    const rollups = aggregateEpicWaveTelemetry(allEvents, {
      budgetsByEpic: options.budgetsByEpic,
      budgetsByWave: options.budgetsByWave,
      defaultBudgetUsd: options.defaultBudgetUsd,
    });

    const totalsTokens = emptyUsage();
    let thoughtsTokens = 0;
    let totalCostUsd = 0;
    let turns = 0;
    let compactions = 0;
    let errors = 0;
    const byModel: Record<string, { tokens: TokenUsage; costUsd: number; turnCount: number }> = {};

    for (const ev of allEvents) {
      totalsTokens.input += ev.tokens.input;
      totalsTokens.output += ev.tokens.output;
      totalsTokens.cacheRead += ev.tokens.cacheRead;
      totalsTokens.cacheCreate += ev.tokens.cacheCreate;
      thoughtsTokens += ev.thoughtsTokens;
      totalCostUsd += ev.costUsd;
      if (ev.isCompaction) compactions += 1;
      else if (ev.tokens.input + ev.tokens.output + ev.tokens.cacheRead > 0) turns += 1;
      if (ev.status === "ERROR") errors += 1;

      const modelKey = ev.model || "unknown";
      const bucket = (byModel[modelKey] ??= { tokens: emptyUsage(), costUsd: 0, turnCount: 0 });
      bucket.tokens.input += ev.tokens.input;
      bucket.tokens.output += ev.tokens.output;
      bucket.tokens.cacheRead += ev.tokens.cacheRead;
      bucket.tokens.cacheCreate += ev.tokens.cacheCreate;
      bucket.costUsd = roundUsd(bucket.costUsd + ev.costUsd);
      if (!ev.isCompaction && ev.tokens.input + ev.tokens.output + ev.tokens.cacheRead > 0) {
        bucket.turnCount += 1;
      }
    }

    const { hitRate } = computeCacheMetrics(totalsTokens, "");

    return {
      baseDir: this.baseDir,
      scannedAt: Date.now(),
      conversations,
      byEpic: rollups.byEpic,
      byWave: rollups.byWave,
      byEpicWave: rollups.byEpicWave,
      byModel,
      totals: {
        conversations: conversations.length,
        turns,
        compactions,
        errors,
        tokens: totalsTokens,
        thoughtsTokens,
        costUsd: roundUsd(totalCostUsd),
        cacheHitRate: hitRate,
      },
      quotaSignals,
    };
  }
}

export function createAntigravityProvider(options: AntigravityAdapterOptions = {}): AntigravityProviderAdapter {
  return new AntigravityProviderAdapter(options);
}
