import type { TokenUsage } from "../types.js";
import { getPricing, normalizeModelId, type ModelPricing } from "../pricing.js";
import type { SwarmTelemetryEvent } from "./otel.js";

export type PricingPolicyMode = "managed-cloud" | "byok-enterprise" | "hybrid";
export type PricingSlaTier = "economy" | "standard" | "priority" | "enterprise";

export interface PricingRoutingRule {
  id: string;
  targetModel: string;
  matchRoles?: readonly string[];
  matchModelPrefixes?: readonly string[];
  matchSlices?: readonly string[];
  maxTotalTokens?: number;
}

export interface PricingPolicy {
  id: string;
  name: string;
  mode: PricingPolicyMode;
  slaTier: PricingSlaTier;
  /** Multiplier applied on top of underlying provider cost (e.g. 1.0 BYOK pass-through, 1.30 managed SLA). */
  markupMultiplier: number;
  /** Optional monthly fixed platform fee prorated or tracked alongside usage. */
  platformFeeMonthlyUsd?: number;
  /** Optional per-slice orchestration/metering fee. */
  platformFeePerSliceUsd?: number;
  /** Negotiated per-model pricing overrides (e.g. AWS Bedrock enterprise rates). */
  modelOverrides?: Record<string, Partial<ModelPricing>>;
  /** Declarative multi-model cost-routing rules evaluated in order. */
  routingRules?: readonly PricingRoutingRule[];
  /** Optional target KV-cache hit ratio [0..1] to model B0-B3 prefix stratification savings. */
  kvCacheTargetHitRatio?: number;
}

export interface PolicySliceBreakdown {
  sliceId: string;
  events: number;
  routedEvents: number;
  baselineUsd: number;
  providerCostUsd: number;
  simulatedUsd: number;
  savingsUsd: number;
}

export interface PricingPolicySimulationResult {
  policyId: string;
  policyName: string;
  mode: PricingPolicyMode;
  slaTier: PricingSlaTier;
  eventCount: number;
  routedEventCount: number;
  totalTokens: number;
  baselineUsd: number;
  providerCostUsd: number;
  platformFeesUsd: number;
  simulatedUsd: number;
  savingsUsd: number;
  savingsPercent: number;
  grossMarginUsd: number;
  grossMarginPercent: number;
  effectiveCostPer1MTokensUsd: number;
  baselineKvCacheHitRatio: number;
  simulatedKvCacheHitRatio: number;
  bySlice: Record<string, PolicySliceBreakdown>;
  byTargetModel: Record<string, { events: number; providerCostUsd: number; simulatedUsd: number }>;
}

export interface PolicyComparisonResult {
  recommendedPolicyId: string;
  results: PricingPolicySimulationResult[];
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Resolves effective pricing for `model` by merging base pricing with policy overrides. */
export function resolveEffectivePricing(model: string, policy: PricingPolicy): ModelPricing {
  const base = getPricing(model);
  if (!policy.modelOverrides) return base;

  const normalized = normalizeModelId(model);
  let override: Partial<ModelPricing> | undefined = policy.modelOverrides[model] ?? policy.modelOverrides[normalized];
  if (!override) {
    for (const [prefix, candidate] of Object.entries(policy.modelOverrides)) {
      if (model.startsWith(prefix) || normalized.startsWith(prefix)) {
        override = candidate;
        break;
      }
    }
  }
  if (!override) return base;

  return {
    inputPer1M: override.inputPer1M ?? base.inputPer1M,
    outputPer1M: override.outputPer1M ?? base.outputPer1M,
    cacheReadPer1M: override.cacheReadPer1M ?? base.cacheReadPer1M,
    cacheWritePer1M: override.cacheWritePer1M ?? base.cacheWritePer1M,
  };
}

function computeModelCost(tokens: TokenUsage, pricing: ModelPricing): number {
  return (
    (tokens.input * pricing.inputPer1M +
      tokens.output * pricing.outputPer1M +
      tokens.cacheRead * pricing.cacheReadPer1M +
      tokens.cacheCreate * pricing.cacheWritePer1M) /
    1_000_000
  );
}

function selectRoutedModel(event: SwarmTelemetryEvent, policy: PricingPolicy): { targetModel: string; routed: boolean } {
  if (!policy.routingRules || policy.routingRules.length === 0) {
    return { targetModel: event.model, routed: false };
  }

  const normalized = normalizeModelId(event.model);
  const totalToks = event.tokens.input + event.tokens.output + event.tokens.cacheRead + event.tokens.cacheCreate;

  for (const rule of policy.routingRules) {
    if (rule.matchRoles && rule.matchRoles.length > 0 && !rule.matchRoles.includes(event.role)) {
      continue;
    }
    if (
      rule.matchModelPrefixes &&
      rule.matchModelPrefixes.length > 0 &&
      !rule.matchModelPrefixes.some((p) => event.model.startsWith(p) || normalized.startsWith(p))
    ) {
      continue;
    }
    if (rule.matchSlices && rule.matchSlices.length > 0 && !rule.matchSlices.includes(event.sliceId)) {
      continue;
    }
    if (typeof rule.maxTotalTokens === "number" && totalToks > rule.maxTotalTokens) {
      continue;
    }
    return { targetModel: rule.targetModel, routed: rule.targetModel !== event.model };
  }

  return { targetModel: event.model, routed: false };
}

function projectTokensWithKvTarget(tokens: TokenUsage, targetHitRatio?: number): TokenUsage {
  if (typeof targetHitRatio !== "number" || !Number.isFinite(targetHitRatio)) {
    return tokens;
  }
  const clamped = Math.min(1, Math.max(0, targetHitRatio));
  const totalIn = tokens.input + tokens.cacheRead + tokens.cacheCreate;
  if (totalIn === 0) return tokens;

  const currentRatio = tokens.cacheRead / totalIn;
  if (currentRatio >= clamped) return tokens;

  const targetCacheRead = Math.round(totalIn * clamped);
  const remaining = totalIn - targetCacheRead;
  // Keep cacheCreate bounded within remaining, rest is uncached input
  const cacheCreate = Math.min(tokens.cacheCreate, remaining);
  const input = Math.max(0, remaining - cacheCreate);
  return {
    input,
    output: tokens.output,
    cacheRead: targetCacheRead,
    cacheCreate,
  };
}

/** Simulates USD spend, routing impact, KV-cache optimization, and margin for a candidate `PricingPolicy`. */
export function simulatePricingPolicy(
  events: readonly SwarmTelemetryEvent[],
  policy: PricingPolicy
): PricingPolicySimulationResult {
  let baselineUsd = 0;
  let providerCostUsd = 0;
  let routedEventCount = 0;
  let totalTokens = 0;

  let baseInputTotal = 0;
  let baseCacheReadTotal = 0;
  let simInputTotal = 0;
  let simCacheReadTotal = 0;

  const sliceMap = new Map<string, PolicySliceBreakdown>();
  const modelMap = new Map<string, { events: number; providerCostUsd: number; simulatedUsd: number }>();

  for (const ev of events) {
    const baseTokens = ev.tokens;
    const baseEvCost = ev.costUsd > 0 ? ev.costUsd : computeModelCost(baseTokens, getPricing(ev.model));
    baselineUsd += baseEvCost;

    const { targetModel, routed } = selectRoutedModel(ev, policy);
    if (routed) routedEventCount += 1;

    const projectedTokens = projectTokensWithKvTarget(baseTokens, policy.kvCacheTargetHitRatio);
    const effectivePricing = resolveEffectivePricing(targetModel, policy);
    const evProviderCost = computeModelCost(projectedTokens, effectivePricing);
    const evSimulatedCost = evProviderCost * policy.markupMultiplier;

    providerCostUsd += evProviderCost;

    const evTotalTokens =
      projectedTokens.input + projectedTokens.output + projectedTokens.cacheRead + projectedTokens.cacheCreate;
    totalTokens += evTotalTokens;

    baseInputTotal += baseTokens.input + baseTokens.cacheRead + baseTokens.cacheCreate;
    baseCacheReadTotal += baseTokens.cacheRead;
    simInputTotal += projectedTokens.input + projectedTokens.cacheRead + projectedTokens.cacheCreate;
    simCacheReadTotal += projectedTokens.cacheRead;

    const sliceKey = ev.sliceId || "unassigned";
    const sBucket = sliceMap.get(sliceKey) ?? {
      sliceId: sliceKey,
      events: 0,
      routedEvents: 0,
      baselineUsd: 0,
      providerCostUsd: 0,
      simulatedUsd: 0,
      savingsUsd: 0,
    };
    sBucket.events += 1;
    if (routed) sBucket.routedEvents += 1;
    sBucket.baselineUsd += baseEvCost;
    sBucket.providerCostUsd += evProviderCost;
    sBucket.simulatedUsd += evSimulatedCost;
    sliceMap.set(sliceKey, sBucket);

    const modelKey = targetModel || "unknown";
    const mBucket = modelMap.get(modelKey) ?? { events: 0, providerCostUsd: 0, simulatedUsd: 0 };
    mBucket.events += 1;
    mBucket.providerCostUsd += evProviderCost;
    mBucket.simulatedUsd += evSimulatedCost;
    modelMap.set(modelKey, mBucket);
  }

  const sliceCount = sliceMap.size;
  const perSliceFee = policy.platformFeePerSliceUsd ?? 0;
  const monthlyFee = policy.platformFeeMonthlyUsd ?? 0;
  const platformFeesUsd = perSliceFee * sliceCount + monthlyFee;

  const usageBilledUsd = providerCostUsd * policy.markupMultiplier;
  const simulatedUsd = roundUsd(usageBilledUsd + platformFeesUsd);
  const roundedBaseline = roundUsd(baselineUsd);
  const roundedProvider = roundUsd(providerCostUsd);
  const savingsUsd = roundUsd(roundedBaseline - simulatedUsd);
  const savingsPercent = roundedBaseline > 0 ? Math.round((savingsUsd / roundedBaseline) * 10_000) / 10_000 : 0;
  const grossMarginUsd = roundUsd(simulatedUsd - roundedProvider);
  const grossMarginPercent = simulatedUsd > 0 ? Math.round((grossMarginUsd / simulatedUsd) * 10_000) / 10_000 : 0;

  const bySlice: Record<string, PolicySliceBreakdown> = {};
  for (const [k, v] of sliceMap) {
    const sSim = roundUsd(v.simulatedUsd + perSliceFee);
    const sBase = roundUsd(v.baselineUsd);
    bySlice[k] = {
      sliceId: v.sliceId,
      events: v.events,
      routedEvents: v.routedEvents,
      baselineUsd: sBase,
      providerCostUsd: roundUsd(v.providerCostUsd),
      simulatedUsd: sSim,
      savingsUsd: roundUsd(sBase - sSim),
    };
  }

  const byTargetModel: Record<string, { events: number; providerCostUsd: number; simulatedUsd: number }> = {};
  for (const [k, v] of modelMap) {
    byTargetModel[k] = {
      events: v.events,
      providerCostUsd: roundUsd(v.providerCostUsd),
      simulatedUsd: roundUsd(v.simulatedUsd),
    };
  }

  return {
    policyId: policy.id,
    policyName: policy.name,
    mode: policy.mode,
    slaTier: policy.slaTier,
    eventCount: events.length,
    routedEventCount,
    totalTokens,
    baselineUsd: roundedBaseline,
    providerCostUsd: roundedProvider,
    platformFeesUsd: roundUsd(platformFeesUsd),
    simulatedUsd,
    savingsUsd,
    savingsPercent,
    grossMarginUsd,
    grossMarginPercent,
    effectiveCostPer1MTokensUsd: totalTokens > 0 ? roundUsd((simulatedUsd / totalTokens) * 1_000_000) : 0,
    baselineKvCacheHitRatio: baseInputTotal > 0 ? baseCacheReadTotal / baseInputTotal : 0,
    simulatedKvCacheHitRatio: simInputTotal > 0 ? simCacheReadTotal / simInputTotal : 0,
    bySlice,
    byTargetModel,
  };
}

/** Compares multiple pricing policies against the same event stream, ordered lowest-to-highest customer cost. */
export function comparePricingPolicies(
  events: readonly SwarmTelemetryEvent[],
  policies: readonly PricingPolicy[]
): PolicyComparisonResult {
  const results = policies.map((p) => simulatePricingPolicy(events, p));
  results.sort((a, b) => a.simulatedUsd - b.simulatedUsd);
  return {
    recommendedPolicyId: results[0]?.policyId ?? "",
    results,
  };
}

/** Built-in reference policies aligned with Managed Cloud SLA vs Enterprise BYOK Bedrock routing. */
export function createReferencePricingPolicies(): PricingPolicy[] {
  return [
    {
      id: "managed-cloud-standard",
      name: "Managed Cloud Standard (Multi-Model Routed + B0-B3 KV Cache)",
      mode: "managed-cloud",
      slaTier: "standard",
      markupMultiplier: 1.25,
      kvCacheTargetHitRatio: 0.85,
      routingRules: [
        {
          id: "route-scouts-to-hydrogen",
          targetModel: "gemini-4-hydrogen-high",
          matchRoles: ["scout", "verifier-fast", "read-only"],
        },
        {
          id: "route-workers-to-neon",
          targetModel: "gemini-4-neon-high",
          matchRoles: ["worker", "author"],
          matchModelPrefixes: ["claude-opus-4", "gemini-4-carbon"],
        },
      ],
    },
    {
      id: "byok-bedrock-enterprise",
      name: "Enterprise BYOK Bedrock (Zero Markup + Negotiated Cache)",
      mode: "byok-enterprise",
      slaTier: "enterprise",
      markupMultiplier: 1.0,
      platformFeeMonthlyUsd: 0,
      modelOverrides: {
        "claude-sonnet-4": { inputPer1M: 2.55, outputPer1M: 12.75, cacheReadPer1M: 0.255, cacheWritePer1M: 3.1875 },
        "claude-opus-4": { inputPer1M: 12.75, outputPer1M: 63.75, cacheReadPer1M: 1.275, cacheWritePer1M: 15.9375 },
      },
    },
  ];
}
