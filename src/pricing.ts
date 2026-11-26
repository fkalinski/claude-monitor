import type { TokenUsage } from "./types.js";

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M: number;
  cacheWritePer1M: number;
}

interface PricingEntry {
  prefix: string;
  pricing: ModelPricing;
  contextWindow: number;
}

const PRICING_TABLE: PricingEntry[] = [
  {
    prefix: "claude-opus-4",
    pricing: { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 },
    contextWindow: 200_000,
  },
  {
    prefix: "claude-sonnet-4",
    pricing: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
    contextWindow: 200_000,
  },
  {
    prefix: "claude-haiku-4",
    pricing: { inputPer1M: 0.8, outputPer1M: 4, cacheReadPer1M: 0.08, cacheWritePer1M: 1 },
    contextWindow: 200_000,
  },
  // Older Claude models
  {
    prefix: "claude-3-5-sonnet",
    pricing: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
    contextWindow: 200_000,
  },
  {
    prefix: "claude-3-5-haiku",
    pricing: { inputPer1M: 0.8, outputPer1M: 4, cacheReadPer1M: 0.08, cacheWritePer1M: 1 },
    contextWindow: 200_000,
  },
  // Antigravity / Gemini tiers
  {
    prefix: "gemini-4-carbon",
    pricing: { inputPer1M: 4, outputPer1M: 18, cacheReadPer1M: 0.4, cacheWritePer1M: 4.5 },
    contextWindow: 1_000_000,
  },
  {
    prefix: "gemini-4-neon",
    pricing: { inputPer1M: 1.5, outputPer1M: 9, cacheReadPer1M: 0.15, cacheWritePer1M: 1.8 },
    contextWindow: 1_000_000,
  },
  {
    prefix: "gemini-4-hydrogen",
    pricing: { inputPer1M: 0.3, outputPer1M: 1.5, cacheReadPer1M: 0.03, cacheWritePer1M: 0.375 },
    contextWindow: 1_000_000,
  },
  {
    prefix: "gemini-2.5-pro",
    pricing: { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.3125, cacheWritePer1M: 1.5625 },
    contextWindow: 1_000_000,
  },
  {
    prefix: "gemini-2.5-flash-lite",
    pricing: { inputPer1M: 0.1, outputPer1M: 0.4, cacheReadPer1M: 0.025, cacheWritePer1M: 0.125 },
    contextWindow: 1_000_000,
  },
  {
    prefix: "gemini-2.5-flash",
    pricing: { inputPer1M: 0.3, outputPer1M: 2.5, cacheReadPer1M: 0.075, cacheWritePer1M: 0.375 },
    contextWindow: 1_000_000,
  },
  {
    prefix: "gemini-2.0-flash",
    pricing: { inputPer1M: 0.1, outputPer1M: 0.4, cacheReadPer1M: 0.025, cacheWritePer1M: 0.125 },
    contextWindow: 1_000_000,
  },
  // OpenAI / Codex models
  {
    prefix: "gpt-5",
    pricing: { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.5, cacheWritePer1M: 2 },
    contextWindow: 400_000,
  },
  {
    prefix: "gpt-4.1",
    pricing: { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.5, cacheWritePer1M: 2 },
    contextWindow: 1_000_000,
  },
  {
    prefix: "o3",
    pricing: { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.5, cacheWritePer1M: 2 },
    contextWindow: 200_000,
  },
  {
    prefix: "o4-mini",
    pricing: { inputPer1M: 1.1, outputPer1M: 4.4, cacheReadPer1M: 0.275, cacheWritePer1M: 1.1 },
    contextWindow: 200_000,
  },
  {
    prefix: "codex-",
    pricing: { inputPer1M: 1.5, outputPer1M: 6, cacheReadPer1M: 0.375, cacheWritePer1M: 1.5 },
    contextWindow: 200_000,
  },
];

// Default to sonnet pricing for unknown models
const DEFAULT_ENTRY: PricingEntry = PRICING_TABLE[1]!;

const PROVIDER_PREFIXES = [
  "bedrock/anthropic.",
  "bedrock/",
  "anthropic/",
  "anthropic.",
  "vertex/",
  "google/",
  "openai/",
];

export function normalizeModelId(model: string): string {
  let normalized = model.trim();
  for (const prefix of PROVIDER_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length);
      break;
    }
  }
  return normalized;
}

export function listSupportedModelPrefixes(): string[] {
  return PRICING_TABLE.map((entry) => entry.prefix);
}

function lookupEntry(model: string): PricingEntry {
  if (!model) return DEFAULT_ENTRY;
  const normalized = normalizeModelId(model);
  for (const entry of PRICING_TABLE) {
    if (normalized.startsWith(entry.prefix)) return entry;
  }
  return DEFAULT_ENTRY;
}

export function getPricing(model: string): ModelPricing {
  return lookupEntry(model).pricing;
}

export function getContextWindow(model: string): number {
  return lookupEntry(model).contextWindow;
}

export function calculateCost(tokens: TokenUsage, model: string): number {
  const p = getPricing(model);
  return (
    (tokens.input * p.inputPer1M +
      tokens.output * p.outputPer1M +
      tokens.cacheRead * p.cacheReadPer1M +
      tokens.cacheCreate * p.cacheWritePer1M) /
    1_000_000
  );
}

export function formatCost(dollars: number): string {
  if (dollars < 0.005) return "<$0.01";
  if (dollars < 10) return "$" + dollars.toFixed(2);
  return "$" + dollars.toFixed(1);
}

export function computeCacheMetrics(
  tokens: TokenUsage,
  _model: string
): { hitRate: number; savingsPercent: number } {
  const totalInput = tokens.input + tokens.cacheRead + tokens.cacheCreate;
  if (totalInput === 0) return { hitRate: 0, savingsPercent: 0 };

  const hitRate = tokens.cacheRead / totalInput;

  // Savings: compare cost with cache vs hypothetical cost without cache
  // Without cache: all tokens would be charged at full input rate
  // With cache: cacheRead is cheaper, cacheCreate is more expensive
  const p = getPricing(_model);
  const costWith =
    tokens.input * p.inputPer1M +
    tokens.cacheRead * p.cacheReadPer1M +
    tokens.cacheCreate * p.cacheWritePer1M;
  const costWithout = totalInput * p.inputPer1M;

  const savingsPercent = costWithout > 0 ? (costWithout - costWith) / costWithout : 0;

  return { hitRate, savingsPercent };
}

export function renderBar(percent: number, width: number): string {
  const filled = Math.round(percent * width);
  const empty = width - filled;
  return "\u2588".repeat(filled) + "\u2591".repeat(empty);
}
