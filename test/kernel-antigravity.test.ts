import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ProviderDiscoverySpi } from "../src/kernel/index.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

let outDir = "";
let kernel: typeof import("../src/kernel/index.ts");

before(async () => {
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmon-agy-tsc-"));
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

function withTempBrain(fn: (brainDir: string) => Promise<void>): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmon-antigravity-"));
  return fn(tmpDir).finally(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
}

function writeConversation(
  brainDir: string,
  convId: string,
  lines: unknown[],
  options: {
    meta?: Record<string, unknown>;
    messages?: Array<{ filename: string; payload: Record<string, unknown> }>;
    useFull?: boolean;
  } = {}
): string {
  const convDir = path.join(brainDir, convId);
  const logsDir = path.join(convDir, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const fileName = options.useFull ? "transcript_full.jsonl" : "transcript.jsonl";
  const transcriptPath = path.join(logsDir, fileName);
  fs.writeFileSync(
    transcriptPath,
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n",
    "utf8"
  );

  if (options.meta) {
    fs.writeFileSync(path.join(convDir, "trajectory-meta.json"), JSON.stringify(options.meta), "utf8");
  }

  if (options.messages && options.messages.length > 0) {
    const msgsDir = path.join(convDir, ".system_generated", "messages");
    fs.mkdirSync(msgsDir, { recursive: true });
    for (const m of options.messages) {
      fs.writeFileSync(path.join(msgsDir, m.filename), JSON.stringify(m.payload), "utf8");
    }
  }

  return transcriptPath;
}

describe("Ring-0 Antigravity brain/trajectory provider adapter (FB-CLAUDE-004)", () => {
  it("defaults baseDir via os.homedir() + .gemini/antigravity/brain with zero hardcoded home paths", () => {
    const expected = path.join(os.homedir(), ".gemini", "antigravity", "brain");
    assert.equal(kernel.defaultAntigravityBrainDir(), expected);

    const adapter = kernel.createAntigravityProvider();
    const spi: ProviderDiscoverySpi = adapter;
    assert.equal(spi.id, "antigravity");
    assert.equal(adapter.baseDir, expected);

    const src = fs.readFileSync(path.join(ROOT, "src/kernel/antigravity.ts"), "utf8");
    assert.doesNotMatch(src, new RegExp(["", "Users", ""].join("/")));
    assert.doesNotMatch(src, /from\s+['"](?:react|ink|@inkjs|fullscreen-ink|@cm3\/|@core\/|@platform\/)/);
  });

  it("discovers transcript.jsonl and transcript_full.jsonl trajectories under configurable baseDir", async () => {
    await withTempBrain(async (brainDir) => {
      const f1 = writeConversation(brainDir, "conv-a", [
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-26T10:00:00Z",
          model: "gemini-4-neon-high",
          input_tokens: 10_000,
          cache_read_tokens: 0,
          output_tokens: 1_000,
        },
      ]);
      const f2 = writeConversation(
        brainDir,
        "conv-b",
        [
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-26T10:05:00Z",
            model: "gemini-4-hydrogen-high",
            input_tokens: 5_000,
            cache_read_tokens: 15_000,
            output_tokens: 500,
          },
        ],
        { useFull: true }
      );
      // Hidden dir should be skipped
      fs.mkdirSync(path.join(brainDir, ".hidden-cache"), { recursive: true });

      const adapter = new kernel.AntigravityProviderAdapter({ baseDir: brainDir });
      const files = await adapter.discoverSessionFiles();
      assert.deepEqual(files, [f1, f2]);
    });
  });

  it("parses real transcript turns, checkpoints, metadata, swarm messages, and deduplicates requestIds", async () => {
    await withTempBrain(async (brainDir) => {
      const transcript = writeConversation(
        brainDir,
        "conv-w1b",
        [
          "not valid json line",
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-11-26T11:00:00Z",
            content: "Run epic: epic-w1 wave: W1b slice: FB-CLAUDE-004",
          },
          {
            step_index: 1,
            request_id: "req-1",
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-26T11:01:00Z",
            model: "gemini-4-neon-high",
            input_tokens: 100_000,
            cache_read_tokens: 400_000,
            output_tokens: 10_000,
          },
          // Duplicate request_id should be ignored
          {
            step_index: 1,
            request_id: "req-1",
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-26T11:01:00Z",
            model: "gemini-4-neon-high",
            input_tokens: 100_000,
            cache_read_tokens: 400_000,
            output_tokens: 10_000,
          },
          {
            step_index: 2,
            source: "SYSTEM",
            type: "CHECKPOINT",
            status: "DONE",
            created_at: "2026-11-26T11:02:00Z",
            input_tokens: 10_000,
            cache_read_tokens: 500_000,
            output_tokens: 5_000,
          },
          {
            step_index: 3,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-26T11:03:00Z",
            content: "[quota] low-quota warning pool=antigravity-neon 15% remaining",
          },
          {
            step_index: 4,
            source: "MODEL",
            type: "GENERIC",
            status: "ERROR",
            created_at: "2026-11-26T11:04:00Z",
            error: "rate limited",
          },
        ],
        {
          messages: [
            {
              filename: "msg-1.json",
              payload: {
                timestamp: "2026-11-26T11:00:01Z",
                content: "Your assignment (recorded on the board as #40 for @cmon-dev): execute W1b",
              },
            },
          ],
        }
      );

      const adapter = kernel.createAntigravityProvider({ baseDir: brainDir });
      const events = await adapter.parseTokenEvents(transcript);
      assert.equal(events.length, 4);

      assert.equal(events[0]!.epicId, "epic-w1");
      assert.equal(events[0]!.waveId, "W1b");
      assert.equal(events[0]!.sliceId, "FB-CLAUDE-004");
      assert.equal(events[0]!.agentName, "cmon-dev");
      assert.equal(events[0]!.quotaPool, "antigravity-neon");
      // gemini-4-neon: 100k*1.5/1M + 400k*0.15/1M + 10k*9/1M = 0.15 + 0.06 + 0.09 = 0.30
      assert.ok(Math.abs(events[0]!.costUsd - 0.3) < 1e-6);

      // Checkpoint inherits fallbackModel (gemini-4-neon-high)
      assert.equal(events[1]!.isCompaction, true);
      assert.equal(events[1]!.model, "gemini-4-neon-high");

      // Quota signal parsed
      assert.equal(events[2]!.quotaSignal?.status, "warning");
      assert.equal(events[2]!.quotaSignal?.remainingPct, 15);
      assert.equal(events[2]!.quotaSignal?.pool, "antigravity-neon");

      // Error captured
      assert.equal(events[3]!.status, "ERROR");

      const summary = await adapter.summarizeConversation(path.dirname(transcript));
      assert.ok(summary);
      assert.equal(summary.turnCount, 1);
      assert.equal(summary.compactionCount, 1);
      assert.equal(summary.errorCount, 1);
      assert.equal(summary.quotaStatus, "warning");
      assert.equal(summary.tokens.input, 110_000);
      assert.equal(summary.tokens.cacheRead, 900_000);
      assert.equal(summary.tokens.output, 15_000);
    });
  });

  it("collects per-epic and per-wave token, quota, and USD budget rollups", async () => {
    await withTempBrain(async (brainDir) => {
      writeConversation(
        brainDir,
        "conv-w1a",
        [
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-26T09:00:00Z",
            model: "gemini-4-carbon-high",
            input_tokens: 1_000_000,
            cache_read_tokens: 0,
            output_tokens: 100_000,
          },
        ],
        {
          meta: {
            epicId: "epic-kernel",
            waveId: "W1a",
            sliceId: "FB-CMON-001",
            agentName: "kernel-architect",
            quotaPool: "antigravity-carbon",
          },
        }
      );

      writeConversation(
        brainDir,
        "conv-w1b",
        [
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-26T12:00:00Z",
            model: "gemini-4-hydrogen-high",
            usageMetadata: {
              promptTokenCount: 1_000_000,
              cachedContentTokenCount: 800_000,
              candidatesTokenCount: 50_000,
              thoughtsTokenCount: 50_000,
            },
            quota: {
              pool: "antigravity-hydrogen",
              status: "exhausted",
              remainingTokens: 0,
              limitTokens: 2_000_000,
            },
          },
        ],
        {
          meta: {
            epicId: "epic-kernel",
            waveId: "W1b",
            sliceId: "FB-CLAUDE-004",
            agentName: "cmon-dev",
          },
        }
      );

      const adapter = new kernel.AntigravityProviderAdapter({ baseDir: brainDir });
      const snapshot = await adapter.collectTelemetry({
        budgetsByEpic: { "epic-kernel": 5.0 },
        budgetsByWave: { W1a: 5.0, W1b: 1.0 },
      });

      assert.equal(snapshot.totals.conversations, 2);
      assert.equal(snapshot.totals.turns, 2);
      // W1a carbon: 1M*4 + 100k*18/1M = 4.0 + 1.8 = 5.8 USD
      assert.ok(Math.abs(snapshot.byWave["W1a"]!.costUsd - 5.8) < 1e-6);
      assert.equal(snapshot.byWave["W1a"]!.overBudget, true);
      assert.ok(snapshot.byWave["W1a"]!.budgetRemainingUsd! < 0);

      // W1b hydrogen: uncached=200k*0.3/1M=0.06, cached=800k*0.03/1M=0.024, out=(50k+50k)*1.5/1M=0.15 => 0.234
      assert.ok(Math.abs(snapshot.byWave["W1b"]!.costUsd - 0.234) < 1e-6);
      assert.equal(snapshot.byWave["W1b"]!.overBudget, false);
      assert.equal(snapshot.byWave["W1b"]!.quotaStatus, "exhausted");
      assert.equal(snapshot.byWave["W1b"]!.thoughtsTokens, 50_000);
      assert.ok(Math.abs(snapshot.byWave["W1b"]!.cacheHitRate - 0.8) < 1e-9);

      // Combined epic rollup
      assert.equal(snapshot.byEpic["epic-kernel"]!.overBudget, true);
      assert.equal(snapshot.byEpic["epic-kernel"]!.quotaStatus, "exhausted");
      assert.equal(snapshot.byEpicWave["epic-kernel::W1b"]!.conversationIds[0], "conv-w1b");

      // Filtered collect
      const onlyW1b = await adapter.collectTelemetry({ waveId: "W1b" });
      assert.equal(onlyW1b.totals.conversations, 1);
      assert.ok(onlyW1b.byWave["W1a"] === undefined);
    });
  });

  it("handles missing baseDir and malformed line edge cases cleanly", async () => {
    const adapter = new kernel.AntigravityProviderAdapter({
      baseDir: path.join(os.tmpdir(), "non-existent-antigravity-brain-dir-xyz"),
    });
    assert.deepEqual(await adapter.discoverSessionFiles(), []);
    const snap = await adapter.collectTelemetry();
    assert.equal(snap.totals.conversations, 0);
    assert.equal(snap.totals.costUsd, 0);

    assert.equal(kernel.parseAntigravityTranscriptLine("[]", { conversationId: "c", filePath: "f.jsonl" }), null);
    assert.equal(kernel.parseAntigravityTranscriptLine("{bad", { conversationId: "c", filePath: "f.jsonl" }), null);

    const emptyRollup = kernel.aggregateEpicWaveTelemetry([]);
    assert.deepEqual(emptyRollup.byEpic, {});
  });
});
