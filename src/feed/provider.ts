import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeFeedRev, confineRequestedRoots } from "./canonical.js";
import { readTelemetrySnapshot } from "./telemetry-reader.js";
import type {
  FeedChange,
  FeedContext,
  FeedDescriptor,
  FeedPage,
  FeedProvider,
  FeedQuery,
  FeedSortSpec,
  FeedSourceDescriptor,
} from "./types.js";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 500;
const WATCH_DEBOUNCE_MS = 60;
const FORBIDDEN_FILTER_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_QUERY_KEYS = new Set(["filters", "sort", "cursor", "limit"]);

const RAW_DESCRIPTOR: FeedDescriptor = {
  schema: "feed-descriptor@1",
  feedId: "monitor.sessions",
  publisher: "claude-monitor",
  title: "Claude Monitor",
  sources: [
    {
      sourceId: "monitor.sessions",
      entityType: "session",
      keyField: "sessionId",
      queryMode: "snapshot",
      fields: [
        { key: "sessionId", type: "string", label: "Session" },
        { key: "provider", type: "enum", label: "Provider" },
        { key: "repo", type: "string", label: "Repo" },
        { key: "branch", type: "string", label: "Branch" },
        {
          key: "status",
          type: "enum",
          label: "Status",
          tone: {
            running: "primary",
            idle: "muted",
            done: "success",
            error: "danger",
          },
        },
        { key: "startedAt", type: "instant", label: "Started" },
        { key: "lastActivityAt", type: "instant", label: "Last Activity" },
        { key: "tokensIn", type: "number", label: "Tokens In" },
        { key: "tokensOut", type: "number", label: "Tokens Out" },
        { key: "cacheReadShare", type: "number", label: "Cache Read Share" },
      ],
      filterable: ["provider", "repo", "branch", "status"],
      sortable: ["startedAt", "lastActivityAt", "tokensIn", "tokensOut", "cacheReadShare"],
      defaultSort: { field: "lastActivityAt", direction: "desc" },
      provenance: { kind: "telemetry-jsonl", detail: "Session JSONL telemetry" },
    },
    {
      sourceId: "monitor.quota",
      entityType: "quota-pool",
      keyField: "poolId",
      queryMode: "snapshot",
      fields: [
        { key: "poolId", type: "string", label: "Pool" },
        { key: "provider", type: "enum", label: "Provider" },
        { key: "tier", type: "enum", label: "Tier" },
        { key: "usedShare", type: "number", label: "Used Share" },
        { key: "headroom", type: "number", label: "Headroom" },
        {
          key: "status",
          type: "enum",
          label: "Status",
          tone: {
            healthy: "success",
            warning: "warning",
            critical: "danger",
            exhausted: "danger",
          },
        },
        { key: "usedTokens", type: "number", label: "Used Tokens" },
        { key: "usedUsd", type: "number", label: "Used USD" },
      ],
      filterable: ["provider", "tier", "status"],
      sortable: ["usedShare", "headroom", "usedTokens", "usedUsd"],
      defaultSort: { field: "headroom", direction: "asc" },
      provenance: { kind: "quota-pool-tracker", detail: "QuotaPoolTracker" },
    },
    {
      sourceId: "monitor.cost",
      entityType: "cost-bucket",
      keyField: "bucketKey",
      queryMode: "paged",
      fields: [
        { key: "bucketKey", type: "string", label: "Bucket" },
        { key: "day", type: "string", label: "Day" },
        { key: "lane", type: "string", label: "Lane" },
        { key: "events", type: "number", label: "Events" },
        { key: "tokensIn", type: "number", label: "Tokens In" },
        { key: "tokensOut", type: "number", label: "Tokens Out" },
        { key: "cacheReadTokens", type: "number", label: "Cache Read Tokens" },
        { key: "cacheHitRatio", type: "number", label: "Cache Hit Ratio" },
        { key: "costUsd", type: "number", label: "Cost USD" },
        { key: "cacheSavingsUsd", type: "number", label: "Cache Savings USD" },
      ],
      filterable: ["day", "lane"],
      sortable: ["day", "lane", "events", "tokensIn", "tokensOut", "costUsd", "cacheHitRatio"],
      defaultSort: { field: "day", direction: "desc" },
      provenance: { kind: "swarm-telemetry-summary", detail: "SwarmTelemetrySummary by lane and day" },
    },
  ],
  commands: [],
};

export const CLAUDE_MONITOR_FEED_DESCRIPTOR: FeedDescriptor = Object.freeze(RAW_DESCRIPTOR);

const SOURCE_MAP = new Map<string, FeedSourceDescriptor>(
  CLAUDE_MONITOR_FEED_DESCRIPTOR.sources.map((s) => [s.sourceId, s])
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPrimitiveScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function defaultTelemetryRoots(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".claude", "projects"),
    path.join(home, ".gemini", "antigravity", "brain"),
  ].filter((p) => fs.existsSync(p));
}

function resolveCtxRoots(
  ctx: FeedContext | undefined,
  configuredRoots: readonly string[],
  hasConfiguredRoots: boolean
): string[] {
  if (hasConfiguredRoots) {
    return confineRequestedRoots(
      Array.isArray(ctx?.roots) && ctx.roots.length > 0 ? ctx.roots : undefined,
      configuredRoots
    );
  }
  if (Array.isArray(ctx?.roots) && ctx.roots.length > 0) {
    const valid = ctx.roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0);
    if (valid.length !== ctx.roots.length) {
      throw new Error("ctx.roots must contain non-empty path strings");
    }
    return valid;
  }
  return defaultTelemetryRoots();
}

function resolveClockIsoAndMs(ctx: FeedContext | undefined): { generatedAt: string; nowMs: number } {
  const iso =
    typeof ctx?.clock?.nowIso === "function" ? ctx.clock.nowIso() : new Date().toISOString();
  const ms =
    typeof ctx?.clock?.nowMs === "function"
      ? ctx.clock.nowMs()
      : Number.isFinite(Date.parse(iso))
        ? Date.parse(iso)
        : Date.now();
  return { generatedAt: iso, nowMs: ms };
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""));
}

function applyPagedQuery(
  rows: readonly Record<string, unknown>[],
  source: FeedSourceDescriptor,
  query: FeedQuery
): { rows: Record<string, unknown>[]; nextCursor: string | null } {
  if (!isPlainObject(query)) {
    throw new Error("FeedQuery must be a plain object");
  }
  for (const key of Object.keys(query)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new Error(`Unknown FeedQuery key '${key}'`);
    }
  }

  const filterable = new Set(source.filterable ?? []);
  const sortable = new Set(source.sortable ?? []);

  let filtered = [...rows];

  if (query.filters !== undefined) {
    if (!isPlainObject(query.filters)) {
      throw new Error("query.filters must be a plain object");
    }
    for (const [k, v] of Object.entries(query.filters)) {
      if (!k || FORBIDDEN_FILTER_KEYS.has(k) || !filterable.has(k)) {
        throw new Error(`query.filters['${k}'] is not filterable`);
      }
      if (!isPrimitiveScalar(v)) {
        throw new Error(`query.filters['${k}'] must be a primitive scalar`);
      }
      filtered = filtered.filter((row) => row[k] === v);
    }
  }

  let sort: FeedSortSpec = source.defaultSort ?? { field: source.keyField, direction: "asc" };
  if (query.sort !== undefined) {
    if (!isPlainObject(query.sort)) {
      throw new Error("query.sort must be an object");
    }
    if (typeof query.sort.field !== "string" || !sortable.has(query.sort.field)) {
      throw new Error(`query.sort.field '${String(query.sort.field)}' is not sortable`);
    }
    if (query.sort.direction !== "asc" && query.sort.direction !== "desc") {
      throw new Error(`query.sort.direction must be 'asc' or 'desc'`);
    }
    sort = { field: query.sort.field, direction: query.sort.direction };
  }

  filtered.sort((a, b) => {
    const cmp = compareValues(a[sort.field], b[sort.field]);
    if (cmp !== 0) return sort.direction === "desc" ? -cmp : cmp;
    return String(a[source.keyField] ?? "").localeCompare(String(b[source.keyField] ?? ""));
  });

  let offset = 0;
  if (query.cursor !== undefined && query.cursor !== null) {
    if (typeof query.cursor !== "string") {
      throw new Error("query.cursor must be a string or null");
    }
    const m = query.cursor.match(/^offset:(\d+)$/);
    if (!m) {
      throw new Error(`Invalid cursor '${query.cursor}'`);
    }
    offset = Number(m[1]);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > filtered.length) {
      throw new Error(`Cursor out of range '${query.cursor}'`);
    }
  }

  let limit = DEFAULT_PAGE_LIMIT;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "number" || !Number.isInteger(query.limit) || query.limit <= 0) {
      throw new Error("query.limit must be a positive integer");
    }
    limit = Math.min(query.limit, MAX_PAGE_LIMIT);
  }

  const pageRows = filtered.slice(offset, offset + limit);
  const nextOffset = offset + pageRows.length;
  const nextCursor = nextOffset < filtered.length ? `offset:${nextOffset}` : null;
  return { rows: pageRows, nextCursor };
}

export interface ClaudeMonitorFeedProviderOptions {
  roots?: string[];
  watchDebounceMs?: number;
}

export function createClaudeMonitorFeedProvider(
  options: ClaudeMonitorFeedProviderOptions = {}
): FeedProvider {
  const hasConfiguredRoots = Array.isArray(options.roots);
  const defaultRoots = hasConfiguredRoots ? [...options.roots!] : [];
  const debounceMs =
    typeof options.watchDebounceMs === "number" && options.watchDebounceMs > 0
      ? options.watchDebounceMs
      : WATCH_DEBOUNCE_MS;

  function computeAllRevs(roots: readonly string[], nowMs: number): Map<string, string> {
    const data = readTelemetrySnapshot(roots, nowMs);
    return new Map<string, string>([
      ["monitor.sessions", computeFeedRev(data.sessions)],
      ["monitor.quota", computeFeedRev(data.quota)],
      ["monitor.cost", computeFeedRev(data.costBuckets)],
    ]);
  }

  return {
    descriptor(): FeedDescriptor {
      return structuredClone(CLAUDE_MONITOR_FEED_DESCRIPTOR);
    },

    async snapshot(sourceId: string, ctx: FeedContext): Promise<FeedPage> {
      const source = SOURCE_MAP.get(sourceId);
      if (!source) {
        throw new Error(`Unknown source '${sourceId}'`);
      }
      if (source.queryMode !== "snapshot") {
        throw new Error(`Source '${sourceId}' is paged; use page('${sourceId}', query, ctx)`);
      }

      const roots = resolveCtxRoots(ctx, defaultRoots, hasConfiguredRoots);
      const { generatedAt, nowMs } = resolveClockIsoAndMs(ctx);
      const data = readTelemetrySnapshot(roots, nowMs);
      const rows = sourceId === "monitor.sessions" ? data.sessions : data.quota;

      return {
        schema: "feed-page@1",
        sourceId,
        rev: computeFeedRev(rows),
        generatedAt,
        sourceRefs: data.sourceRefs,
        rows,
        nextCursor: null,
        warnings: data.warnings,
      };
    },

    async page(sourceId: string, query: FeedQuery = {}, ctx: FeedContext): Promise<FeedPage> {
      const source = SOURCE_MAP.get(sourceId);
      if (!source) {
        throw new Error(`Unknown source '${sourceId}'`);
      }
      if (source.queryMode !== "paged") {
        throw new Error(`Source '${sourceId}' is snapshot; use snapshot('${sourceId}', ctx)`);
      }

      const roots = resolveCtxRoots(ctx, defaultRoots, hasConfiguredRoots);
      const { generatedAt, nowMs } = resolveClockIsoAndMs(ctx);
      const data = readTelemetrySnapshot(roots, nowMs);
      const { rows, nextCursor } = applyPagedQuery(data.costBuckets, source, query);

      return {
        schema: "feed-page@1",
        sourceId,
        rev: computeFeedRev(rows),
        generatedAt,
        sourceRefs: data.sourceRefs,
        rows,
        nextCursor,
        warnings: data.warnings,
      };
    },

    watch(emit: (change: FeedChange) => void, ctx: FeedContext): () => void {
      if (typeof emit !== "function") {
        throw new TypeError("watch(emit, ctx) requires an emit callback");
      }
      const roots = resolveCtxRoots(ctx, defaultRoots, hasConfiguredRoots);
      const { nowMs } = resolveClockIsoAndMs(ctx);
      let lastRevs = computeAllRevs(roots, nowMs);
      let closed = false;
      let timer: NodeJS.Timeout | null = null;
      const watchers: fs.FSWatcher[] = [];

      const checkNow = (): void => {
        if (closed) return;
        const { nowMs: curMs } = resolveClockIsoAndMs(ctx);
        const nextRevs = computeAllRevs(roots, curMs);
        const changedSourceIds: string[] = [];
        for (const source of CLAUDE_MONITOR_FEED_DESCRIPTOR.sources) {
          const id = source.sourceId;
          if (nextRevs.get(id) !== lastRevs.get(id)) {
            changedSourceIds.push(id);
          }
        }
        lastRevs = nextRevs;
        if (changedSourceIds.length > 0) {
          const rev =
            changedSourceIds.length === 1
              ? nextRevs.get(changedSourceIds[0]!)!
              : computeFeedRev(
                  changedSourceIds.map((id) => ({ sourceId: id, rev: nextRevs.get(id)! }))
                );
          emit({
            schema: "feed-change@1",
            sourceIds: changedSourceIds,
            rev,
          });
        }
      };

      const scheduleCheck = (): void => {
        if (closed) return;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          checkNow();
        }, debounceMs);
        timer.unref?.();
      };

      for (const root of roots) {
        if (!fs.existsSync(root)) continue;
        try {
          const watcher = fs.watch(fs.realpathSync(root), { recursive: true }, (_event, filename) => {
            if (typeof filename === "string" && filename.includes(".cache")) return;
            scheduleCheck();
          });
          watcher.on("error", () => {
            // Ignore watcher errors on removed roots
          });
          watchers.push(watcher);
        } catch {
          // Ignore watch setup failure on unsupported fs
        }
      }

      const stop = (): void => {
        if (closed) return;
        closed = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        for (const w of watchers) {
          try {
            w.close();
          } catch {
            // Ignore close errors
          }
        }
        watchers.length = 0;
      };

      if (ctx?.signal) {
        if (ctx.signal.aborted) {
          stop();
        } else {
          ctx.signal.addEventListener("abort", stop, { once: true });
        }
      }

      return stop;
    },
  };
}
