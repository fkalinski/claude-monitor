import type { TokenUsage } from "../types.js";

export type QuotaPoolTier = "subscription" | "managed-cloud" | "byok-enterprise" | "free-tier";
export type QuotaPoolStatus = "healthy" | "warning" | "critical" | "exhausted";

export interface QuotaPoolConfig {
  poolId: string;
  provider: string;
  tier: QuotaPoolTier;
  /** Rolling window in ms; 0 means cumulative (non-expiring) pool budget. */
  windowMs: number;
  maxRequests?: number;
  maxTokens?: number;
  maxUsd?: number;
  /** Utilization ratio [0..1] where status flips to warning (default 0.80). */
  softWarnRatio?: number;
  /** Utilization ratio [0..1] where status flips to critical (default 0.95). */
  criticalRatio?: number;
}

export interface QuotaUsageRecord {
  timestamp: number;
  requests: number;
  tokens: number;
  costUsd: number;
}

export interface QuotaObservation {
  poolId: string;
  timestamp?: number;
  remainingPct?: number;
  remainingTokens?: number;
  remainingRequests?: number;
  exhausted?: boolean;
  resetAtMs?: number;
}

export interface QuotaPoolHeadroom {
  poolId: string;
  provider: string;
  tier: QuotaPoolTier;
  status: QuotaPoolStatus;
  usedRequests: number;
  usedTokens: number;
  usedUsd: number;
  remainingRequests: number | null;
  remainingTokens: number | null;
  remainingUsd: number | null;
  /** Minimum remaining headroom ratio [0..1] across all configured limits/observations. */
  headroomRatio: number;
  utilizationRatio: number;
  resetAtMs: number | null;
}

export interface PoolSelectionEstimate {
  estimatedTokens?: number;
  estimatedUsd?: number;
  estimatedRequests?: number;
}

export interface PoolSelectionResult {
  selectedPoolId: string | null;
  reason: string;
  candidates: QuotaPoolHeadroom[];
}

function roundRatio(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function totalTokenCount(usage?: Partial<TokenUsage> | number): number {
  if (typeof usage === "number") return Number.isFinite(usage) && usage > 0 ? usage : 0;
  if (!usage) return 0;
  return (
    (usage.input ?? 0) +
    (usage.output ?? 0) +
    (usage.cacheRead ?? 0) +
    (usage.cacheCreate ?? 0)
  );
}

/**
 * Pure-Node subscription & provider quota-pool headroom tracker (`FB-CMON-001`).
 */
export class QuotaPoolTracker {
  private pools = new Map<string, QuotaPoolConfig>();
  private records = new Map<string, QuotaUsageRecord[]>();
  private observations = new Map<string, QuotaObservation>();

  constructor(configs: readonly QuotaPoolConfig[] = []) {
    for (const cfg of configs) {
      this.registerPool(cfg);
    }
  }

  registerPool(config: QuotaPoolConfig): void {
    this.pools.set(config.poolId, { ...config });
    if (!this.records.has(config.poolId)) {
      this.records.set(config.poolId, []);
    }
  }

  recordUsage(
    poolId: string,
    usage: {
      tokens?: Partial<TokenUsage> | number;
      costUsd?: number;
      requests?: number;
      timestamp?: number;
    }
  ): void {
    if (!this.pools.has(poolId)) {
      this.registerPool({
        poolId,
        provider: "unknown",
        tier: "managed-cloud",
        windowMs: 0,
      });
    }
    const ts = typeof usage.timestamp === "number" && Number.isFinite(usage.timestamp) ? usage.timestamp : Date.now();
    const list = this.records.get(poolId)!;
    list.push({
      timestamp: ts,
      requests: typeof usage.requests === "number" && Number.isFinite(usage.requests) ? Math.max(0, usage.requests) : 1,
      tokens: totalTokenCount(usage.tokens),
      costUsd: typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) ? Math.max(0, usage.costUsd) : 0,
    });
  }

  recordObservation(obs: QuotaObservation): void {
    if (!this.pools.has(obs.poolId)) {
      this.registerPool({
        poolId: obs.poolId,
        provider: "unknown",
        tier: "managed-cloud",
        windowMs: 0,
      });
    }
    this.observations.set(obs.poolId, {
      ...obs,
      timestamp: obs.timestamp ?? Date.now(),
    });
  }

  getPoolHeadroom(poolId: string, now = Date.now()): QuotaPoolHeadroom | null {
    const cfg = this.pools.get(poolId);
    if (!cfg) return null;

    const rawRecords = this.records.get(poolId) ?? [];
    const cutoff = cfg.windowMs > 0 ? now - cfg.windowMs : Number.NEGATIVE_INFINITY;
    const active = cfg.windowMs > 0 ? rawRecords.filter((r) => r.timestamp >= cutoff) : rawRecords;
    if (cfg.windowMs > 0 && active.length !== rawRecords.length) {
      this.records.set(poolId, active);
    }

    let usedRequests = 0;
    let usedTokens = 0;
    let usedUsd = 0;
    let earliestTs = Number.POSITIVE_INFINITY;

    for (const r of active) {
      usedRequests += r.requests;
      usedTokens += r.tokens;
      usedUsd += r.costUsd;
      if (r.timestamp < earliestTs) earliestTs = r.timestamp;
    }

    const obs = this.observations.get(poolId);
    const activeObs =
      obs && (cfg.windowMs <= 0 || (obs.timestamp ?? now) >= cutoff) ? obs : undefined;

    const ratios: number[] = [];

    let remainingRequests: number | null = null;
    if (typeof cfg.maxRequests === "number" && cfg.maxRequests > 0) {
      remainingRequests = Math.max(0, cfg.maxRequests - usedRequests);
      ratios.push(remainingRequests / cfg.maxRequests);
    }
    if (typeof activeObs?.remainingRequests === "number") {
      remainingRequests =
        remainingRequests !== null
          ? Math.min(remainingRequests, Math.max(0, activeObs.remainingRequests))
          : Math.max(0, activeObs.remainingRequests);
      if (typeof cfg.maxRequests === "number" && cfg.maxRequests > 0) {
        ratios.push(remainingRequests / cfg.maxRequests);
      }
    }

    let remainingTokens: number | null = null;
    if (typeof cfg.maxTokens === "number" && cfg.maxTokens > 0) {
      remainingTokens = Math.max(0, cfg.maxTokens - usedTokens);
      ratios.push(remainingTokens / cfg.maxTokens);
    }
    if (typeof activeObs?.remainingTokens === "number") {
      remainingTokens =
        remainingTokens !== null
          ? Math.min(remainingTokens, Math.max(0, activeObs.remainingTokens))
          : Math.max(0, activeObs.remainingTokens);
      if (typeof cfg.maxTokens === "number" && cfg.maxTokens > 0) {
        ratios.push(remainingTokens / cfg.maxTokens);
      }
    }

    let remainingUsd: number | null = null;
    if (typeof cfg.maxUsd === "number" && cfg.maxUsd > 0) {
      remainingUsd = Math.max(0, roundUsd(cfg.maxUsd - usedUsd));
      ratios.push(remainingUsd / cfg.maxUsd);
    }

    if (typeof activeObs?.remainingPct === "number" && Number.isFinite(activeObs.remainingPct)) {
      ratios.push(Math.min(1, Math.max(0, activeObs.remainingPct / 100)));
    }
    if (activeObs?.exhausted) {
      ratios.push(0);
    }

    const headroomRatio = ratios.length > 0 ? roundRatio(Math.min(...ratios)) : 1;
    const utilizationRatio = roundRatio(Math.max(0, Math.min(1, 1 - headroomRatio)));
    const softWarn = cfg.softWarnRatio ?? 0.8;
    const critical = cfg.criticalRatio ?? 0.95;

    let status: QuotaPoolStatus = "healthy";
    if (headroomRatio <= 0 || activeObs?.exhausted) {
      status = "exhausted";
    } else if (utilizationRatio >= critical) {
      status = "critical";
    } else if (utilizationRatio >= softWarn) {
      status = "warning";
    }

    const resetAtMs =
      activeObs?.resetAtMs ??
      (cfg.windowMs > 0 && Number.isFinite(earliestTs) ? earliestTs + cfg.windowMs : null);

    return {
      poolId: cfg.poolId,
      provider: cfg.provider,
      tier: cfg.tier,
      status,
      usedRequests,
      usedTokens,
      usedUsd: roundUsd(usedUsd),
      remainingRequests,
      remainingTokens,
      remainingUsd,
      headroomRatio,
      utilizationRatio,
      resetAtMs,
    };
  }

  getAllHeadroom(now = Date.now()): QuotaPoolHeadroom[] {
    const out: QuotaPoolHeadroom[] = [];
    for (const poolId of this.pools.keys()) {
      const hr = this.getPoolHeadroom(poolId, now);
      if (hr) out.push(hr);
    }
    return out;
  }

  /**
   * Selects the best pool strictly from explicitly approved `candidatePoolIds`
   * based on remaining headroom and estimated consumption.
   */
  selectBestPool(
    candidatePoolIds: readonly string[],
    estimate: PoolSelectionEstimate = {},
    now = Date.now()
  ): PoolSelectionResult {
    const candidates: QuotaPoolHeadroom[] = [];
    for (const id of candidatePoolIds) {
      const hr = this.getPoolHeadroom(id, now);
      if (hr) candidates.push(hr);
    }

    const estTokens = estimate.estimatedTokens ?? 0;
    const estUsd = estimate.estimatedUsd ?? 0;
    const estReqs = estimate.estimatedRequests ?? 1;

    const eligible = candidates.filter((c) => {
      if (c.status === "exhausted") return false;
      if (c.remainingTokens !== null && c.remainingTokens < estTokens) return false;
      if (c.remainingUsd !== null && c.remainingUsd < estUsd) return false;
      if (c.remainingRequests !== null && c.remainingRequests < estReqs) return false;
      return true;
    });

    if (eligible.length === 0) {
      return {
        selectedPoolId: null,
        reason: "No candidate pool has sufficient remaining quota headroom",
        candidates,
      };
    }

    const statusRank: Record<QuotaPoolStatus, number> = {
      healthy: 3,
      warning: 2,
      critical: 1,
      exhausted: 0,
    };

    eligible.sort((a, b) => {
      const rankDiff = statusRank[b.status] - statusRank[a.status];
      if (rankDiff !== 0) return rankDiff;
      return b.headroomRatio - a.headroomRatio;
    });

    const winner = eligible[0]!;
    return {
      selectedPoolId: winner.poolId,
      reason: `Selected '${winner.poolId}' (${winner.status}, ${(winner.headroomRatio * 100).toFixed(1)}% headroom)`,
      candidates,
    };
  }
}
