import type { TokenUsage } from "../types.js";
import { calculateCost, getPricing } from "../pricing.js";

export type SwarmSourceFormat =
  | "otel-span"
  | "otel-log"
  | "swarm-jsonl"
  | "archspec-jsonl"
  | "claude-jsonl"
  | "antigravity-jsonl";

export type SwarmEventKind =
  | "llm_usage"
  | "tool_call"
  | "gate_event"
  | "quota_event"
  | "session_settle"
  | "swarm_message"
  | "error";

export interface SwarmTelemetryEvent {
  id: string;
  requestId?: string;
  traceId?: string;
  spanId?: string;
  timestamp: number;
  sourceFormat: SwarmSourceFormat;
  kind: SwarmEventKind;
  provider: string;
  model: string;
  quotaPool: string;
  epicId: string;
  waveId: string;
  sliceId: string;
  agentId: string;
  role: string;
  tokens: TokenUsage;
  costUsd: number;
  durationMs: number;
  status: "ok" | "error" | "throttled" | "warning";
  cacheHit: boolean;
  attributes: Record<string, string | number | boolean>;
}

export interface KvCacheStats {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  kvCacheHitRatio: number;
  turnCount: number;
  cacheHitTurnCount: number;
  turnCacheHitRate: number;
  uncachedHypotheticalInputUsd: number;
  actualInputSideUsd: number;
  cacheSavingsUsd: number;
  cacheSavingsRatio: number;
}

export interface AttributionBucket {
  key: string;
  events: number;
  tokens: TokenUsage;
  costUsd: number;
  durationMs: number;
  errors: number;
  kvCacheHitRatio: number;
  cacheSavingsUsd: number;
}

export interface SwarmTelemetrySummary {
  totalEvents: number;
  duplicateCount: number;
  malformedLines: number;
  tokens: TokenUsage;
  totalCostUsd: number;
  kvCache: KvCacheStats;
  bySlice: Record<string, AttributionBucket>;
  byEpic: Record<string, AttributionBucket>;
  byWave: Record<string, AttributionBucket>;
  byModel: Record<string, AttributionBucket>;
  byProvider: Record<string, AttributionBucket>;
  byAgent: Record<string, AttributionBucket>;
}

function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function numOrZero(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function strOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseTimestampMs(value: unknown, nanoValue?: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num)) {
      return num > 1e14 ? Math.floor(num / 1_000_000) : num > 1e11 ? num : num * 1000;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof nanoValue === "string" || typeof nanoValue === "number") {
    const nano = Number(nanoValue);
    if (Number.isFinite(nano) && nano > 0) {
      return nano > 1e14 ? Math.floor(nano / 1_000_000) : nano;
    }
  }
  return Date.now();
}

function unwrapOtelValue(rawValue: unknown): string | number | boolean | undefined {
  if (rawValue === null || rawValue === undefined) return undefined;
  if (typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "boolean") {
    return rawValue;
  }
  if (typeof rawValue === "object" && !Array.isArray(rawValue)) {
    const obj = rawValue as Record<string, unknown>;
    if (typeof obj.stringValue === "string") return obj.stringValue;
    if (typeof obj.intValue === "number" || typeof obj.intValue === "string") return Number(obj.intValue);
    if (typeof obj.doubleValue === "number" || typeof obj.doubleValue === "string") return Number(obj.doubleValue);
    if (typeof obj.boolValue === "boolean") return obj.boolValue;
  }
  return undefined;
}

function normalizeOtelAttributes(rawAttrs: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (Array.isArray(rawAttrs)) {
    for (const item of rawAttrs) {
      if (!item || typeof item !== "object") continue;
      const kv = item as Record<string, unknown>;
      const key = strOrEmpty(kv.key);
      if (!key) continue;
      const val = unwrapOtelValue(kv.value);
      if (val !== undefined && !Number.isNaN(val)) out[key] = val;
    }
    return out;
  }
  if (rawAttrs && typeof rawAttrs === "object") {
    for (const [key, value] of Object.entries(rawAttrs as Record<string, unknown>)) {
      const unwrapped = unwrapOtelValue(value);
      if (unwrapped !== undefined && !Number.isNaN(unwrapped)) out[key] = unwrapped;
    }
  }
  return out;
}

function inferProvider(model: string, explicit: string): string {
  if (explicit) return explicit;
  const lower = model.toLowerCase();
  if (lower.startsWith("bedrock/")) return "bedrock";
  if (lower.startsWith("vertex/")) return "vertex";
  if (lower.includes("claude")) return "anthropic";
  if (lower.includes("gemini")) return "antigravity";
  if (lower.startsWith("gpt-") || lower.startsWith("o3") || lower.startsWith("o4") || lower.startsWith("codex-")) {
    return "openai";
  }
  return "unknown";
}

function inferQuotaPool(provider: string, model: string, explicit: string): string {
  if (explicit) return explicit;
  const lower = model.toLowerCase();
  if (lower.includes("carbon")) return "antigravity-carbon";
  if (lower.includes("neon")) return "antigravity-neon";
  if (lower.includes("hydrogen")) return "antigravity-hydrogen";
  if (provider === "bedrock") return "bedrock-enterprise";
  if (provider === "anthropic") return "anthropic-claude";
  if (provider && provider !== "unknown") return `${provider}-default`;
  return "default-pool";
}

function buildOtelSpanEvent(
  span: Record<string, unknown>,
  resourceAttrs: Record<string, string | number | boolean>,
  sourceFormat: SwarmSourceFormat
): SwarmTelemetryEvent {
  const spanAttrs = normalizeOtelAttributes(span.attributes);
  const attrs: Record<string, string | number | boolean> = { ...resourceAttrs, ...spanAttrs };

  const model =
    strOrEmpty(attrs["gen_ai.response.model"]) ||
    strOrEmpty(attrs["gen_ai.request.model"]) ||
    strOrEmpty(attrs["llm.model"]) ||
    strOrEmpty(attrs["model"]) ||
    strOrEmpty(span.model);

  const provider = inferProvider(
    model,
    strOrEmpty(attrs["swarm.provider"]) ||
      strOrEmpty(attrs["gen_ai.provider.name"]) ||
      strOrEmpty(attrs["gen_ai.system"]) ||
      strOrEmpty(attrs["provider"])
  );

  const tokens: TokenUsage = {
    input: numOrZero(
      attrs["gen_ai.usage.input_tokens"] ?? attrs["gen_ai.usage.prompt_tokens"] ?? attrs["llm.usage.prompt_tokens"]
    ),
    output: numOrZero(
      attrs["gen_ai.usage.output_tokens"] ??
        attrs["gen_ai.usage.completion_tokens"] ??
        attrs["llm.usage.completion_tokens"]
    ),
    cacheRead: numOrZero(
      attrs["gen_ai.usage.cache_read_input_tokens"] ??
        attrs["gen_ai.usage.cached_tokens"] ??
        attrs["swarm.cache_read_tokens"]
    ),
    cacheCreate: numOrZero(
      attrs["gen_ai.usage.cache_creation_input_tokens"] ?? attrs["swarm.cache_create_tokens"]
    ),
  };

  const explicitCost =
    typeof attrs["swarm.cost_usd"] === "number"
      ? attrs["swarm.cost_usd"]
      : typeof attrs["gen_ai.usage.cost_usd"] === "number"
        ? attrs["gen_ai.usage.cost_usd"]
        : null;
  const costUsd = explicitCost !== null ? explicitCost : calculateCost(tokens, model);

  const startMs = parseTimestampMs(span.startTimeUnixNano ?? span.startTime ?? span.timestamp, span.startTimeUnixNano);
  const endMs = parseTimestampMs(span.endTimeUnixNano ?? span.endTime, span.endTimeUnixNano);
  const durationMs =
    typeof attrs["duration_ms"] === "number"
      ? attrs["duration_ms"]
      : span.endTimeUnixNano || span.endTime
        ? Math.max(0, endMs - startMs)
        : 0;

  const spanId = strOrEmpty(span.spanId ?? span.span_id);
  const traceId = strOrEmpty(span.traceId ?? span.trace_id);
  const requestId =
    strOrEmpty(attrs["gen_ai.response.id"]) ||
    strOrEmpty(attrs["request_id"]) ||
    strOrEmpty(attrs["requestId"]) ||
    (spanId ? `${traceId || "trace"}:${spanId}` : "");

  const statusObj = span.status as Record<string, unknown> | undefined;
  const statusCode = strOrEmpty(statusObj?.code ?? span.statusCode ?? attrs["status"]).toUpperCase();
  const status: SwarmTelemetryEvent["status"] =
    statusCode === "ERROR" || statusCode === "2" || statusCode === "STATUS_CODE_ERROR"
      ? "error"
      : statusCode === "THROTTLED" || statusCode === "429"
        ? "throttled"
        : statusCode === "WARNING"
          ? "warning"
          : "ok";

  const quotaPool = inferQuotaPool(
    provider,
    model,
    strOrEmpty(attrs["swarm.quota_pool"] ?? attrs["quota_pool"] ?? attrs["quotaPool"])
  );

  const kindRaw = strOrEmpty(attrs["swarm.kind"] ?? attrs["archspec.kind"] ?? span.kind).toLowerCase();
  const kind: SwarmEventKind =
    kindRaw === "tool_call"
      ? "tool_call"
      : kindRaw === "gate_event" || kindRaw === "gate_prevented"
        ? "gate_event"
        : kindRaw === "quota_event"
          ? "quota_event"
          : kindRaw === "session_settle"
            ? "session_settle"
            : status === "error" && tokens.input + tokens.output + tokens.cacheRead === 0
              ? "error"
              : "llm_usage";

  const cacheHit = Boolean(attrs["swarm.cache_hit"] ?? attrs["cache_hit"]) || tokens.cacheRead > 0;
  const id = requestId || `otel-${traceId || "t"}-${spanId || startMs}`;

  return {
    id,
    ...(requestId ? { requestId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
    timestamp: startMs,
    sourceFormat,
    kind,
    provider,
    model,
    quotaPool,
    epicId: strOrEmpty(attrs["swarm.epic"] ?? attrs["archspec.epic"] ?? attrs["epic_id"]) || "unassigned",
    waveId: strOrEmpty(attrs["swarm.wave"] ?? attrs["archspec.wave"] ?? attrs["wave_id"]) || "unassigned",
    sliceId: strOrEmpty(attrs["swarm.slice"] ?? attrs["archspec.slice"] ?? attrs["slice_id"]) || "unassigned",
    agentId:
      strOrEmpty(attrs["swarm.agent"] ?? attrs["agent.id"] ?? attrs["agent_id"] ?? attrs["service.name"]) || "unknown",
    role: strOrEmpty(attrs["swarm.role"] ?? attrs["role"]) || "worker",
    tokens,
    costUsd: roundUsd(costUsd),
    durationMs,
    status,
    cacheHit,
    attributes: attrs,
  };
}

/** Extracts normalized `SwarmTelemetryEvent[]` from an OTLP JSON payload or flat OTel span/log object. */
export function parseOtelPayload(payload: unknown): SwarmTelemetryEvent[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const events: SwarmTelemetryEvent[] = [];

  // 1. OTLP ExportTraceServiceRequest: resourceSpans -> scopeSpans -> spans
  if (Array.isArray(obj.resourceSpans)) {
    for (const rs of obj.resourceSpans) {
      if (!rs || typeof rs !== "object") continue;
      const rsObj = rs as Record<string, unknown>;
      const resAttrs = normalizeOtelAttributes((rsObj.resource as Record<string, unknown> | undefined)?.attributes);
      const scopeSpans = Array.isArray(rsObj.scopeSpans)
        ? rsObj.scopeSpans
        : Array.isArray(rsObj.instrumentationLibrarySpans)
          ? rsObj.instrumentationLibrarySpans
          : [];
      for (const ss of scopeSpans) {
        if (!ss || typeof ss !== "object") continue;
        const ssObj = ss as Record<string, unknown>;
        const spans = Array.isArray(ssObj.spans) ? ssObj.spans : [];
        for (const span of spans) {
          if (span && typeof span === "object") {
            events.push(buildOtelSpanEvent(span as Record<string, unknown>, resAttrs, "otel-span"));
          }
        }
      }
    }
    return events;
  }

  // 2. OTLP ExportLogsServiceRequest: resourceLogs -> scopeLogs -> logRecords
  if (Array.isArray(obj.resourceLogs)) {
    for (const rl of obj.resourceLogs) {
      if (!rl || typeof rl !== "object") continue;
      const rlObj = rl as Record<string, unknown>;
      const resAttrs = normalizeOtelAttributes((rlObj.resource as Record<string, unknown> | undefined)?.attributes);
      const scopeLogs = Array.isArray(rlObj.scopeLogs) ? rlObj.scopeLogs : [];
      for (const sl of scopeLogs) {
        if (!sl || typeof sl !== "object") continue;
        const records = Array.isArray((sl as Record<string, unknown>).logRecords)
          ? ((sl as Record<string, unknown>).logRecords as unknown[])
          : [];
        for (const rec of records) {
          if (rec && typeof rec === "object") {
            const recObj = rec as Record<string, unknown>;
            events.push(
              buildOtelSpanEvent(
                { ...recObj, timestamp: recObj.timeUnixNano ?? recObj.observedTimeUnixNano },
                resAttrs,
                "otel-log"
              )
            );
          }
        }
      }
    }
    return events;
  }

  // 3. Flat OTel span/log object
  if (obj.spanId || obj.span_id || obj.traceId || obj.trace_id || obj.attributes) {
    const resAttrs = normalizeOtelAttributes((obj.resource as Record<string, unknown> | undefined)?.attributes);
    events.push(buildOtelSpanEvent(obj, resAttrs, obj.severityText || obj.body ? "otel-log" : "otel-span"));
  }

  return events;
}

/** Parses one JSONL line in OTel, swarm-event, archspec telemetry, Claude JSONL, or Antigravity format. */
export function parseSwarmEventLine(rawLine: string): SwarmTelemetryEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const obj = parsed as Record<string, unknown>;

  // OTel envelope or OTel span/log
  if (obj.resourceSpans || obj.resourceLogs || obj.spanId || obj.span_id || obj.attributes) {
    return parseOtelPayload(obj);
  }

  // ArchSpec session-telemetry.jsonl format
  const archKind = strOrEmpty(obj.kind);
  if (
    archKind === "gate_prevented" ||
    archKind === "mcp_call" ||
    archKind === "session_settle" ||
    archKind === "verify_failure" ||
    archKind === "hook_error" ||
    archKind === "rpc_error"
  ) {
    const estTokens = numOrZero(obj.estTokens);
    const tokens: TokenUsage = { input: estTokens, output: 0, cacheRead: 0, cacheCreate: 0 };
    const model = strOrEmpty(obj.model);
    const kind: SwarmEventKind =
      archKind === "mcp_call"
        ? "tool_call"
        : archKind === "session_settle"
          ? "session_settle"
          : archKind === "hook_error" || archKind === "rpc_error" || archKind === "verify_failure"
            ? "error"
            : "gate_event";
    const ts = parseTimestampMs(obj.timestamp ?? obj.ts);
    const reqId = strOrEmpty(obj.requestId ?? obj.request_id ?? obj.id);
    return [
      {
        id: reqId || `archspec-${archKind}-${ts}`,
        ...(reqId ? { requestId: reqId } : {}),
        timestamp: ts,
        sourceFormat: "archspec-jsonl",
        kind,
        provider: strOrEmpty(obj.provider) || "archspec",
        model,
        quotaPool: strOrEmpty(obj.quotaPool ?? obj.quota_pool) || "archspec-local",
        epicId: strOrEmpty(obj.epicId ?? obj.epic_id ?? obj.epic) || "unassigned",
        waveId: strOrEmpty(obj.waveId ?? obj.wave_id ?? obj.wave) || "unassigned",
        sliceId: strOrEmpty(obj.sliceId ?? obj.slice_id ?? obj.slice ?? obj.repo) || "unassigned",
        agentId: strOrEmpty(obj.agentId ?? obj.agent_id ?? obj.agent ?? obj.sessionId) || "archspec",
        role: strOrEmpty(obj.role) || "worker",
        tokens,
        costUsd: model && estTokens > 0 ? roundUsd(calculateCost(tokens, model)) : 0,
        durationMs: numOrZero(obj.durationMs),
        status: obj.isError || kind === "error" ? "error" : "ok",
        cacheHit: obj.cacheHit === true,
        attributes: {},
      },
    ];
  }

  // Claude Code JSONL (`type: "assistant"` + `message.usage`)
  const msg = obj.message as Record<string, unknown> | undefined;
  if (obj.type === "assistant" && msg && typeof msg === "object" && msg.usage && typeof msg.usage === "object") {
    const u = msg.usage as Record<string, unknown>;
    const model = strOrEmpty(msg.model);
    const tokens: TokenUsage = {
      input: numOrZero(u.input_tokens),
      output: numOrZero(u.output_tokens),
      cacheRead: numOrZero(u.cache_read_input_tokens),
      cacheCreate: numOrZero(u.cache_creation_input_tokens),
    };
    const ts = parseTimestampMs(obj.timestamp);
    const reqId = strOrEmpty(obj.requestId ?? msg.id ?? obj.uuid);
    const provider = inferProvider(model, strOrEmpty(obj.provider));
    return [
      {
        id: reqId || `claude-${ts}`,
        ...(reqId ? { requestId: reqId } : {}),
        timestamp: ts,
        sourceFormat: "claude-jsonl",
        kind: "llm_usage",
        provider,
        model,
        quotaPool: inferQuotaPool(provider, model, strOrEmpty(obj.quotaPool ?? obj.quota_pool)),
        epicId: strOrEmpty(obj.epicId ?? obj.epic_id) || "unassigned",
        waveId: strOrEmpty(obj.waveId ?? obj.wave_id) || "unassigned",
        sliceId: strOrEmpty(obj.sliceId ?? obj.slice_id) || "unassigned",
        agentId: strOrEmpty(obj.agentId ?? obj.slug ?? obj.sessionId) || "claude-agent",
        role: strOrEmpty(obj.role) || "worker",
        tokens,
        costUsd: roundUsd(calculateCost(tokens, model)),
        durationMs: numOrZero(obj.durationMs),
        status: "ok",
        cacheHit: tokens.cacheRead > 0,
        attributes: {},
      },
    ];
  }

  // Antigravity transcript or generic swarm JSONL event
  const rawTokens = (obj.tokens ?? obj.usage) as Record<string, unknown> | undefined;
  const hasFlatTokens =
    obj.input_tokens !== undefined ||
    obj.output_tokens !== undefined ||
    obj.cache_read_tokens !== undefined ||
    obj.inputTokens !== undefined ||
    obj.outputTokens !== undefined;
  const tokens: TokenUsage = rawTokens
    ? {
        input: numOrZero(rawTokens.input ?? rawTokens.input_tokens ?? rawTokens.prompt_tokens),
        output: numOrZero(rawTokens.output ?? rawTokens.output_tokens ?? rawTokens.completion_tokens),
        cacheRead: numOrZero(
          rawTokens.cacheRead ?? rawTokens.cache_read_input_tokens ?? rawTokens.cache_read_tokens ?? rawTokens.cached_tokens
        ),
        cacheCreate: numOrZero(
          rawTokens.cacheCreate ?? rawTokens.cache_creation_input_tokens ?? rawTokens.cache_write_tokens
        ),
      }
    : hasFlatTokens
      ? {
          input: numOrZero(obj.input_tokens ?? obj.inputTokens),
          output: numOrZero(obj.output_tokens ?? obj.outputTokens),
          cacheRead: numOrZero(obj.cache_read_tokens ?? obj.cacheReadTokens),
          cacheCreate: numOrZero(obj.cache_write_tokens ?? obj.cacheCreateTokens),
        }
      : emptyUsage();

  const model = strOrEmpty(obj.model);
  const provider = inferProvider(model, strOrEmpty(obj.provider ?? obj.backend));
  const ts = parseTimestampMs(obj.timestamp ?? obj.created_at);
  const reqId = strOrEmpty(obj.requestId ?? obj.request_id ?? obj.id);
  const sourceFormat: SwarmSourceFormat =
    obj.step_index !== undefined || obj.type === "PLANNER_RESPONSE" ? "antigravity-jsonl" : "swarm-jsonl";
  const explicitCost = typeof obj.costUsd === "number" && Number.isFinite(obj.costUsd) ? obj.costUsd : null;
  const costUsd = explicitCost !== null ? explicitCost : calculateCost(tokens, model);

  const rawStatus = strOrEmpty(obj.status).toLowerCase();
  const status: SwarmTelemetryEvent["status"] =
    rawStatus === "error" || Boolean(obj.error)
      ? "error"
      : rawStatus === "throttled" || rawStatus === "exhausted"
        ? "throttled"
        : rawStatus === "warning"
          ? "warning"
          : "ok";

  const rawKind = strOrEmpty(obj.kind ?? obj.event).toLowerCase();
  const kind: SwarmEventKind =
    rawKind === "quota_event" || obj.quota !== undefined
      ? "quota_event"
      : rawKind === "tool_call"
        ? "tool_call"
        : rawKind === "gate_event"
          ? "gate_event"
          : rawKind === "swarm_message"
            ? "swarm_message"
            : rawKind === "error"
              ? "error"
              : "llm_usage";

  return [
    {
      id: reqId || `${sourceFormat}-${ts}-${model || "ev"}`,
      ...(reqId ? { requestId: reqId } : {}),
      timestamp: ts,
      sourceFormat,
      kind,
      provider,
      model,
      quotaPool: inferQuotaPool(provider, model, strOrEmpty(obj.quotaPool ?? obj.quota_pool ?? obj.pool)),
      epicId: strOrEmpty(obj.epicId ?? obj.epic_id ?? obj.epic) || "unassigned",
      waveId: strOrEmpty(obj.waveId ?? obj.wave_id ?? obj.wave) || "unassigned",
      sliceId: strOrEmpty(obj.sliceId ?? obj.slice_id ?? obj.slice) || "unassigned",
      agentId: strOrEmpty(obj.agentId ?? obj.agent_id ?? obj.agent ?? obj.agentName) || "unknown",
      role: strOrEmpty(obj.role) || "worker",
      tokens,
      costUsd: roundUsd(costUsd),
      durationMs: numOrZero(obj.durationMs ?? obj.duration_ms),
      status,
      cacheHit: obj.cacheHit === true || tokens.cacheRead > 0,
      attributes: {},
    },
  ];
}

/** Computes KV-cache hit ratio & USD savings for a single token snapshot and model. */
export function computeKvCacheStats(tokens: TokenUsage, model: string): KvCacheStats {
  const totalInputTokens = tokens.input + tokens.cacheRead + tokens.cacheCreate;
  const kvCacheHitRatio = totalInputTokens > 0 ? Math.min(1, Math.max(0, tokens.cacheRead / totalInputTokens)) : 0;

  const p = getPricing(model);
  const uncachedHypotheticalInputUsd = (totalInputTokens * p.inputPer1M) / 1_000_000;
  const actualInputSideUsd =
    (tokens.input * p.inputPer1M + tokens.cacheRead * p.cacheReadPer1M + tokens.cacheCreate * p.cacheWritePer1M) /
    1_000_000;
  const cacheSavingsUsd = uncachedHypotheticalInputUsd - actualInputSideUsd;
  const cacheSavingsRatio =
    uncachedHypotheticalInputUsd > 0 ? cacheSavingsUsd / uncachedHypotheticalInputUsd : 0;

  return {
    uncachedInputTokens: tokens.input,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheCreate,
    totalInputTokens,
    outputTokens: tokens.output,
    kvCacheHitRatio,
    turnCount: totalInputTokens + tokens.output > 0 ? 1 : 0,
    cacheHitTurnCount: tokens.cacheRead > 0 ? 1 : 0,
    turnCacheHitRate: totalInputTokens + tokens.output > 0 && tokens.cacheRead > 0 ? 1 : 0,
    uncachedHypotheticalInputUsd: roundUsd(uncachedHypotheticalInputUsd),
    actualInputSideUsd: roundUsd(actualInputSideUsd),
    cacheSavingsUsd: roundUsd(cacheSavingsUsd),
    cacheSavingsRatio,
  };
}

/** Aggregates KV-cache stats accurately across multi-model events. */
export function aggregateKvCacheStats(events: readonly SwarmTelemetryEvent[]): KvCacheStats {
  const tokens = emptyUsage();
  let turnCount = 0;
  let cacheHitTurnCount = 0;
  let uncachedHypotheticalInputUsd = 0;
  let actualInputSideUsd = 0;

  for (const ev of events) {
    tokens.input += ev.tokens.input;
    tokens.output += ev.tokens.output;
    tokens.cacheRead += ev.tokens.cacheRead;
    tokens.cacheCreate += ev.tokens.cacheCreate;

    const totalIn = ev.tokens.input + ev.tokens.cacheRead + ev.tokens.cacheCreate;
    if (totalIn + ev.tokens.output > 0 || ev.kind === "llm_usage") {
      turnCount += 1;
      if (ev.cacheHit || ev.tokens.cacheRead > 0) cacheHitTurnCount += 1;
    }

    const stats = computeKvCacheStats(ev.tokens, ev.model);
    uncachedHypotheticalInputUsd += stats.uncachedHypotheticalInputUsd;
    actualInputSideUsd += stats.actualInputSideUsd;
  }

  const totalInputTokens = tokens.input + tokens.cacheRead + tokens.cacheCreate;
  const kvCacheHitRatio = totalInputTokens > 0 ? tokens.cacheRead / totalInputTokens : 0;
  const cacheSavingsUsd = uncachedHypotheticalInputUsd - actualInputSideUsd;

  return {
    uncachedInputTokens: tokens.input,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheCreate,
    totalInputTokens,
    outputTokens: tokens.output,
    kvCacheHitRatio,
    turnCount,
    cacheHitTurnCount,
    turnCacheHitRate: turnCount > 0 ? cacheHitTurnCount / turnCount : 0,
    uncachedHypotheticalInputUsd: roundUsd(uncachedHypotheticalInputUsd),
    actualInputSideUsd: roundUsd(actualInputSideUsd),
    cacheSavingsUsd: roundUsd(cacheSavingsUsd),
    cacheSavingsRatio: uncachedHypotheticalInputUsd > 0 ? cacheSavingsUsd / uncachedHypotheticalInputUsd : 0,
  };
}

function buildAttributionMap(
  events: readonly SwarmTelemetryEvent[],
  keyFn: (ev: SwarmTelemetryEvent) => string
): Record<string, AttributionBucket> {
  const grouped = new Map<string, SwarmTelemetryEvent[]>();
  for (const ev of events) {
    const key = keyFn(ev) || "unassigned";
    const list = grouped.get(key);
    if (list) list.push(ev);
    else grouped.set(key, [ev]);
  }

  const result: Record<string, AttributionBucket> = {};
  for (const [key, list] of grouped) {
    const tokens = emptyUsage();
    let costUsd = 0;
    let durationMs = 0;
    let errors = 0;
    for (const ev of list) {
      tokens.input += ev.tokens.input;
      tokens.output += ev.tokens.output;
      tokens.cacheRead += ev.tokens.cacheRead;
      tokens.cacheCreate += ev.tokens.cacheCreate;
      costUsd += ev.costUsd;
      durationMs += ev.durationMs;
      if (ev.status === "error") errors += 1;
    }
    const kv = aggregateKvCacheStats(list);
    result[key] = {
      key,
      events: list.length,
      tokens,
      costUsd: roundUsd(costUsd),
      durationMs,
      errors,
      kvCacheHitRatio: kv.kvCacheHitRatio,
      cacheSavingsUsd: kv.cacheSavingsUsd,
    };
  }
  return result;
}

/** Stateful deduplicating ingestor for OTel payloads and JSONL swarm telemetry streams. */
export class SwarmTelemetryIngestor {
  private events: SwarmTelemetryEvent[] = [];
  private seenKeys = new Set<string>();
  private duplicateCount = 0;
  private malformedLines = 0;

  ingestEvent(event: SwarmTelemetryEvent): boolean {
    const dedupKey = event.requestId || (event.spanId ? `${event.traceId ?? ""}:${event.spanId}` : "");
    if (dedupKey) {
      if (this.seenKeys.has(dedupKey)) {
        this.duplicateCount += 1;
        return false;
      }
      this.seenKeys.add(dedupKey);
    }
    this.events.push(event);
    return true;
  }

  ingestOtelPayload(payload: unknown): number {
    const parsed = parseOtelPayload(payload);
    let added = 0;
    for (const ev of parsed) {
      if (this.ingestEvent(ev)) added += 1;
    }
    return added;
  }

  ingestLine(rawLine: string): number {
    const trimmed = rawLine.trim();
    if (!trimmed) return 0;
    const parsed = parseSwarmEventLine(trimmed);
    if (parsed.length === 0) {
      this.malformedLines += 1;
      return 0;
    }
    let added = 0;
    for (const ev of parsed) {
      if (this.ingestEvent(ev)) added += 1;
    }
    return added;
  }

  ingestJsonl(content: string): number {
    let added = 0;
    for (const line of content.split(/\r?\n/)) {
      added += this.ingestLine(line);
    }
    return added;
  }

  getEvents(): readonly SwarmTelemetryEvent[] {
    return this.events;
  }

  getSummary(): SwarmTelemetrySummary {
    const tokens = emptyUsage();
    let totalCostUsd = 0;
    for (const ev of this.events) {
      tokens.input += ev.tokens.input;
      tokens.output += ev.tokens.output;
      tokens.cacheRead += ev.tokens.cacheRead;
      tokens.cacheCreate += ev.tokens.cacheCreate;
      totalCostUsd += ev.costUsd;
    }

    return {
      totalEvents: this.events.length,
      duplicateCount: this.duplicateCount,
      malformedLines: this.malformedLines,
      tokens,
      totalCostUsd: roundUsd(totalCostUsd),
      kvCache: aggregateKvCacheStats(this.events),
      bySlice: buildAttributionMap(this.events, (e) => e.sliceId),
      byEpic: buildAttributionMap(this.events, (e) => e.epicId),
      byWave: buildAttributionMap(this.events, (e) => e.waveId),
      byModel: buildAttributionMap(this.events, (e) => e.model || "unknown"),
      byProvider: buildAttributionMap(this.events, (e) => e.provider),
      byAgent: buildAttributionMap(this.events, (e) => e.agentId),
    };
  }

  reset(): void {
    this.events = [];
    this.seenKeys.clear();
    this.duplicateCount = 0;
    this.malformedLines = 0;
  }
}

export function ingestSwarmJsonl(content: string): SwarmTelemetrySummary {
  const ingestor = new SwarmTelemetryIngestor();
  ingestor.ingestJsonl(content);
  return ingestor.getSummary();
}
