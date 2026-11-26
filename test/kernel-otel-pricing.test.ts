import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

let outDir = "";
let kernel: typeof import("../src/kernel/index.ts");

before(async () => {
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmon-otel-tsc-"));
  execFileSync(path.join(ROOT, "node_modules/.bin/tsc"), ["--outDir", outDir], {
    cwd: ROOT,
    stdio: "pipe",
  });
  fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  kernel = (await import(
    pathToFileURL(path.join(outDir, "kernel/index.js")).href
  )) as typeof import("../src/kernel/index.ts");
});

after(() => {
  if (outDir) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

describe("Ring-0 OTel/JSONL ingestion, KV-cache, quota-pool & USD pricing simulation (FB-CMON-001)", () => {
  it("ingests OTLP resourceSpans, flat OTel spans, archspec telemetry, Claude JSONL & Antigravity lines with deduplication", () => {
    const ingestor = new kernel.SwarmTelemetryIngestor();

    // 1. OTLP ExportTraceServiceRequest payload
    const addedOtlp = ingestor.ingestOtelPayload({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "cmon-dev" } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "trace-1",
                  spanId: "span-1",
                  startTimeUnixNano: "1732600000000000000",
                  endTimeUnixNano: "1732600001500000000",
                  attributes: [
                    { key: "gen_ai.system", value: { stringValue: "anthropic" } },
                    { key: "gen_ai.request.model", value: { stringValue: "claude-sonnet-4" } },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: 100_000 } },
                    { key: "gen_ai.usage.output_tokens", value: { intValue: 10_000 } },
                    { key: "gen_ai.usage.cache_read_input_tokens", value: { intValue: 400_000 } },
                    { key: "swarm.epic", value: { stringValue: "epic-w1" } },
                    { key: "swarm.wave", value: { stringValue: "W1b" } },
                    { key: "swarm.slice", value: { stringValue: "FB-CMON-001" } },
                    { key: "swarm.role", value: { stringValue: "worker" } },
                  ],
                },
                // Duplicate spanId must be deduplicated
                {
                  traceId: "trace-1",
                  spanId: "span-1",
                  attributes: [{ key: "gen_ai.request.model", value: { stringValue: "claude-sonnet-4" } }],
                },
              ],
            },
          ],
        },
      ],
    });
    assert.equal(addedOtlp, 1);

    // 2. JSONL stream with Claude, Antigravity, ArchSpec, and malformed lines
    const jsonl = [
      "{bad-json",
      JSON.stringify({
        type: "assistant",
        requestId: "req-claude-1",
        agentId: "agent-alpha",
        sliceId: "FB-CMON-001",
        epicId: "epic-w1",
        waveId: "W1b",
        timestamp: "2026-11-26T12:00:00Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-20250514",
          content: [],
          usage: {
            input_tokens: 200_000,
            output_tokens: 20_000,
            cache_read_input_tokens: 800_000,
            cache_creation_input_tokens: 0,
          },
        },
      }),
      // Duplicate requestId ignored
      JSON.stringify({
        type: "assistant",
        requestId: "req-claude-1",
        timestamp: "2026-11-26T12:00:00Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-20250514",
          content: [],
          usage: { input_tokens: 200_000, output_tokens: 20_000, cache_read_input_tokens: 800_000 },
        },
      }),
      JSON.stringify({
        kind: "mcp_call",
        requestId: "mcp-1",
        tool: "arch_focus",
        estTokens: 250,
        durationMs: 9,
        slice: "FB-CLAUDE-004",
        epic: "epic-w1",
        wave: "W1b",
      }),
      JSON.stringify({
        step_index: 5,
        request_id: "agy-5",
        type: "PLANNER_RESPONSE",
        model: "gemini-4-hydrogen-high",
        input_tokens: 50_000,
        cache_read_tokens: 150_000,
        output_tokens: 5_000,
        epicId: "epic-w1",
        waveId: "W1b",
        sliceId: "FB-CLAUDE-004",
        role: "scout",
      }),
    ].join("\n");

    const addedJsonl = ingestor.ingestJsonl(jsonl);
    assert.equal(addedJsonl, 3);

    const summary = ingestor.getSummary();
    assert.equal(summary.totalEvents, 4);
    assert.equal(summary.duplicateCount, 2);
    assert.equal(summary.malformedLines, 1);

    // Total input tokens: 100k + 200k + 250 + 50k = 350_250
    assert.equal(summary.tokens.input, 350_250);
    // Cache read tokens: 400k + 800k + 150k = 1_350_000
    assert.equal(summary.tokens.cacheRead, 1_350_000);
    // KV hit ratio: 1_350_000 / (350_250 + 1_350_000) ~= 0.794
    assert.ok(summary.kvCache.kvCacheHitRatio > 0.79 && summary.kvCache.kvCacheHitRatio < 0.8);
    assert.ok(summary.kvCache.cacheSavingsUsd > 10);

    // Slice attribution
    assert.equal(summary.bySlice["FB-CMON-001"]!.events, 2);
    assert.equal(summary.bySlice["FB-CLAUDE-004"]!.events, 2);
    assert.ok(summary.bySlice["FB-CMON-001"]!.costUsd > summary.bySlice["FB-CLAUDE-004"]!.costUsd);
  });

  it("computes KV-cache hit ratios and handles zero/cache-write edge cases", () => {
    const empty = kernel.computeKvCacheStats({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }, "claude-sonnet-4");
    assert.equal(empty.kvCacheHitRatio, 0);
    assert.equal(empty.cacheSavingsUsd, 0);

    const hot = kernel.computeKvCacheStats(
      { input: 100_000, output: 10_000, cacheRead: 900_000, cacheCreate: 0 },
      "claude-sonnet-4"
    );
    assert.ok(Math.abs(hot.kvCacheHitRatio - 0.9) < 1e-9);
    // Uncached input = 1M * $3 = $3.00; actual = 0.1*3 + 0.9*0.3 = 0.30 + 0.27 = $0.57 => savings $2.43
    assert.ok(Math.abs(hot.cacheSavingsUsd - 2.43) < 1e-6);
  });

  it("tracks quota-pool headroom with rolling windows, observations, and deterministic pool selection", () => {
    const now = 1_000_000;
    const tracker = new kernel.QuotaPoolTracker([
      {
        poolId: "antigravity-neon",
        provider: "antigravity",
        tier: "subscription",
        windowMs: 60_000,
        maxTokens: 1_000_000,
        maxRequests: 100,
        maxUsd: 10,
        softWarnRatio: 0.7,
        criticalRatio: 0.9,
      },
      {
        poolId: "bedrock-enterprise",
        provider: "bedrock",
        tier: "byok-enterprise",
        windowMs: 0,
        maxTokens: 10_000_000,
        maxUsd: 100,
      },
    ]);

    // Expired record outside window should be pruned
    tracker.recordUsage("antigravity-neon", { tokens: 900_000, costUsd: 9, timestamp: now - 120_000 });
    // Active usage: 750k / 1M => 25% headroom => warning
    tracker.recordUsage("antigravity-neon", { tokens: 750_000, costUsd: 3, timestamp: now - 5_000 });

    const neon = tracker.getPoolHeadroom("antigravity-neon", now)!;
    assert.equal(neon.usedTokens, 750_000);
    assert.equal(neon.remainingTokens, 250_000);
    assert.equal(neon.status, "warning");
    assert.ok(Math.abs(neon.headroomRatio - 0.25) < 1e-4);

    // Best pool among approved candidates prefers healthy bedrock-enterprise
    const pick = tracker.selectBestPool(["antigravity-neon", "bedrock-enterprise"], { estimatedTokens: 100_000 }, now);
    assert.equal(pick.selectedPoolId, "bedrock-enterprise");

    // External exhaustion observation marks pool exhausted and blocks selection
    tracker.recordObservation({ poolId: "antigravity-neon", exhausted: true, timestamp: now });
    const exhaustedPick = tracker.selectBestPool(["antigravity-neon"], { estimatedTokens: 1_000 }, now);
    assert.equal(exhaustedPick.selectedPoolId, null);
  });

  it("simulates and compares USD pricing policies across managed-cloud routing and BYOK Bedrock", () => {
    const ingestor = new kernel.SwarmTelemetryIngestor();
    ingestor.ingestJsonl(
      [
        JSON.stringify({
          requestId: "sim-1",
          model: "claude-opus-4-20250514",
          role: "worker",
          sliceId: "FB-CMON-001",
          tokens: { input: 500_000, output: 100_000, cacheRead: 100_000, cacheCreate: 0 },
        }),
        JSON.stringify({
          requestId: "sim-2",
          model: "gemini-4-neon-high",
          role: "scout",
          sliceId: "FB-CLAUDE-004",
          tokens: { input: 400_000, output: 50_000, cacheRead: 100_000, cacheCreate: 0 },
        }),
      ].join("\n")
    );

    const events = ingestor.getEvents();
    const policies = kernel.createReferencePricingPolicies();
    const comparison = kernel.comparePricingPolicies(events, policies);

    assert.equal(comparison.results.length, 2);
    // Managed cloud standard routes opus->neon and scout->hydrogen + targets 85% KV cache hit!
    const managed = comparison.results.find((r) => r.policyId === "managed-cloud-standard")!;
    const byok = comparison.results.find((r) => r.policyId === "byok-bedrock-enterprise")!;

    assert.equal(managed.routedEventCount, 2);
    assert.ok(managed.simulatedKvCacheHitRatio >= 0.84);
    assert.ok(managed.simulatedUsd < managed.baselineUsd);
    assert.ok(managed.grossMarginUsd > 0);
    assert.ok(byok.simulatedUsd < byok.baselineUsd);
    assert.equal(byok.grossMarginUsd, 0);
    assert.equal(comparison.recommendedPolicyId, "managed-cloud-standard");
    assert.ok(managed.bySlice["FB-CMON-001"]!.savingsUsd > 0);
  });
});
