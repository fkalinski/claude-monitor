import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

function resolveGitCommonParent(repoRoot: string): string | null {
  try {
    const commonDir = execFileSync("git", ["-C", repoRoot, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!commonDir) return null;
    const absCommon = path.resolve(repoRoot, commonDir);
    return path.dirname(path.dirname(absCommon));
  } catch {
    return null;
  }
}

function resolveKitRoot(): string | null {
  const candidates: string[] = [];
  if (process.env.KIT_ROOT) candidates.push(path.resolve(process.env.KIT_ROOT));
  if (process.env.ECOSYSTEM_ROOT) {
    candidates.push(path.resolve(process.env.ECOSYSTEM_ROOT, "fkalinski-ecosystem-kit"));
    candidates.push(path.resolve(process.env.ECOSYSTEM_ROOT, ".swarm-kit"));
  }
  const commonParent = resolveGitCommonParent(ROOT);
  if (commonParent) {
    candidates.push(path.resolve(commonParent, "fkalinski-ecosystem-kit"));
    candidates.push(path.resolve(commonParent, "kit-main"));
    candidates.push(path.resolve(commonParent, ".swarm-kit"));
  }
  candidates.push(
    path.resolve(ROOT, "../fkalinski-ecosystem-kit"),
    path.resolve(ROOT, "../.swarm-kit"),
    path.resolve(ROOT, "../../fkalinski-ecosystem-kit"),
    path.resolve(ROOT, "../../.swarm-kit"),
    path.resolve(os.homedir(), "dev/fkalinski/fkalinski-ecosystem-kit"),
    path.resolve(os.homedir(), "dev/fkalinski/.swarm-kit"),
  );

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "scripts/lib/feeds/feed-conformance.mjs"))) {
      return dir;
    }
  }
  return null;
}

const KIT_ROOT = resolveKitRoot();
assert.ok(KIT_ROOT, "Could not locate fkalinski-ecosystem-kit (.swarm-kit) with scripts/lib/feeds/feed-conformance.mjs");

const { createFeedConformanceSuite, FEED_CONFORMANCE_ARMS } = (await import(
  pathToFileURL(path.join(KIT_ROOT, "scripts/lib/feeds/feed-conformance.mjs")).href
)) as {
  FEED_CONFORMANCE_ARMS: readonly string[];
  createFeedConformanceSuite: () => {
    name: string;
    arms: readonly string[];
    assert: (
      provider: unknown,
      opts: { ctx: Record<string, unknown>; cacheDirs?: string[] }
    ) => Promise<{ ok: boolean; suite: string; passed: number; failed: number }>;
  };
};

const {
  validateFeedDescriptor,
  validateFeedPage,
  validateFeedChange,
  computeFeedRev,
} = (await import(pathToFileURL(path.join(KIT_ROOT, "scripts/lib/feeds/feed-spi.mjs")).href)) as {
  validateFeedDescriptor: (d: unknown) => { valid: boolean; errors: string[] };
  validateFeedPage: (p: unknown) => { valid: boolean; errors: string[] };
  validateFeedChange: (c: unknown) => { valid: boolean; errors: string[] };
  computeFeedRev: (rows: Record<string, unknown>[]) => string;
};

const { createStdioFeedAdapter } = (await import(
  pathToFileURL(path.join(KIT_ROOT, "scripts/lib/feeds/stdio-feed-adapter.mjs")).href
)) as {
  createStdioFeedAdapter: (
    entry: Record<string, unknown>,
    opts?: Record<string, unknown>
  ) => {
    start: () => Promise<{ available: boolean; reason: string | null }>;
    stop: () => Promise<void>;
    descriptor: () => Record<string, unknown> | null;
    snapshot: (sourceId: string, ctx: Record<string, unknown>) => Promise<Record<string, unknown>>;
    page: (sourceId: string, query: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<Record<string, unknown>>;
    watch: (emit: (change: Record<string, unknown>) => void) => () => void;
    commands: Record<string, unknown>;
  };
};

export function assertNoSensitiveDataInRows(
  rows: readonly Record<string, unknown>[],
  forbiddenSubstrings: readonly string[] = []
): void {
  const serialized = JSON.stringify(rows);
  assert.equal(serialized.includes("/home/"), false, `Emitted rows leaked a /home/ path: ${serialized}`);
  assert.equal(serialized.includes("/Users/"), false, `Emitted rows leaked a /Users/ path: ${serialized}`);
  assert.equal(serialized.includes("/root/"), false, `Emitted rows leaked a /root/ path: ${serialized}`);
  assert.equal(/(?:^|["\s])~[\\/]/.test(serialized), false, `Emitted rows leaked a ~/ path: ${serialized}`);
  assert.equal(/[A-Za-z]:\\\\Users\\\\/i.test(serialized), false, `Emitted rows leaked a Windows Users path: ${serialized}`);
  for (const s of forbiddenSubstrings) {
    assert.equal(serialized.includes(s), false, `Emitted rows leaked forbidden text '${s}': ${serialized}`);
  }
}

function makeFixtureRoot(): {
  baseDir: string;
  rootDir: string;
  cacheDir: string;
  claudeSessionFile: string;
  cleanup: () => void;
} {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmon-feed-fixture-"));
  const rootDir = path.join(baseDir, "root");
  const cacheDir = path.join(rootDir, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, "stale-cache.json"), JSON.stringify({ stale: true }), "utf8");

  // 1. Claude Code session JSONL with prompt text and /home/ paths in raw input
  const claudeDir = path.join(rootDir, "-home-alice-dev-fkalinski-chats");
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeSessionFile = path.join(claudeDir, "11111111-2222-3333-4444-555555555555.jsonl");
  const claudeLines = [
    {
      type: "user",
      sessionId: "11111111-2222-3333-4444-555555555555",
      timestamp: "2026-12-10T10:00:00.000Z",
      cwd: "/home/alice/dev/fkalinski/chats",
      gitBranch: "feat/session-feed",
      message: {
        role: "user",
        content: "SECRET_PROMPT_USER_TEXT please inspect /home/alice/secret-file.ts",
      },
    },
    {
      type: "assistant",
      sessionId: "11111111-2222-3333-4444-555555555555",
      requestId: "req-c-1",
      timestamp: "2026-12-10T10:01:00.000Z",
      cwd: "/home/alice/dev/fkalinski/chats",
      gitBranch: "feat/session-feed",
      waveId: "W2",
      sliceId: "chats:CH1",
      quotaPool: "anthropic-claude",
      message: {
        role: "assistant",
        model: "claude-sonnet-4",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "SECRET_ASSISTANT_REPLY_TEXT done" }],
        usage: {
          input_tokens: 1000,
          output_tokens: 250,
          cache_read_input_tokens: 4000,
          cache_creation_input_tokens: 0,
        },
      },
    },
    // Duplicate requestId must be deduplicated
    {
      type: "assistant",
      sessionId: "11111111-2222-3333-4444-555555555555",
      requestId: "req-c-1",
      timestamp: "2026-12-10T10:01:00.000Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4",
        content: [],
        usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 4000 },
      },
    },
  ];
  fs.writeFileSync(claudeSessionFile, claudeLines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

  // 2. Antigravity trajectory JSONL
  const agLogsDir = path.join(rootDir, "brain", "conv-ag-1", ".system_generated", "logs");
  fs.mkdirSync(agLogsDir, { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "brain", "conv-ag-1", "trajectory-meta.json"),
    JSON.stringify({
      epicId: "epic-gui",
      waveId: "W3",
      sliceId: "gui:S3",
      quotaPool: "antigravity-neon",
    }),
    "utf8"
  );
  const agLines = [
    {
      step_index: 1,
      request_id: "ag-req-1",
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-11T08:00:00.000Z",
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 6000,
      output_tokens: 500,
      prompt: "SECRET_ANTIGRAVITY_PROMPT",
    },
  ];
  fs.writeFileSync(
    path.join(agLogsDir, "transcript.jsonl"),
    agLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8"
  );

  // 3. Swarm telemetry JSONL on a second day/lane + quota pool config
  const swarmFile = path.join(rootDir, "swarm-telemetry.jsonl");
  fs.writeFileSync(
    swarmFile,
    [
      {
        requestId: "sw-1",
        timestamp: "2026-12-11T09:30:00.000Z",
        provider: "openai",
        model: "gpt-5.4",
        quotaPool: "openai-codex",
        waveId: "W4",
        sliceId: "kit:W4b",
        tokens: { input: 3000, output: 300, cacheRead: 1000, cacheCreate: 0 },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
    "utf8"
  );

  fs.writeFileSync(
    path.join(rootDir, "quota-pools.json"),
    JSON.stringify({
      pools: [
        {
          poolId: "anthropic-claude",
          provider: "anthropic",
          tier: "subscription",
          windowMs: 0,
          maxTokens: 20_000,
        },
        {
          poolId: "antigravity-neon",
          provider: "antigravity",
          tier: "subscription",
          windowMs: 0,
          maxTokens: 40_000,
        },
      ],
    }),
    "utf8"
  );

  return {
    baseDir,
    rootDir,
    cacheDir,
    claudeSessionFile,
    cleanup: () => fs.rmSync(baseDir, { recursive: true, force: true }),
  };
}

let feedMod: typeof import("../src/feed/index.ts");

function ensureBuiltDist(): void {
  const feedJs = path.join(ROOT, "dist/feed/index.js");
  const indexJs = path.join(ROOT, "dist/index.js");
  if (!fs.existsSync(feedJs) || !fs.existsSync(indexJs)) {
    execFileSync(path.join(ROOT, "node_modules/.bin/tsc"), [], { cwd: ROOT, stdio: "pipe" });
  }
}

describe("claude-monitor feed-provider@1 & feed --stdio (claude-monitor.gui.sessions-feed)", () => {
  before(async () => {
    ensureBuiltDist();
    feedMod = (await import(
      pathToFileURL(path.join(ROOT, "dist/feed/index.js")).href
    )) as typeof import("../src/feed/index.ts");
  });

  it("passes the linked kit createFeedConformanceSuite() across all 7 arms over fixture JSONL", async () => {
    const fx = makeFixtureRoot();
    try {
      const provider = feedMod.createClaudeMonitorFeedProvider();
      const ctx = {
        mode: "local",
        clock: {
          nowIso: () => "2026-12-11T12:00:00.000Z",
          nowMs: () => Date.parse("2026-12-11T12:00:00.000Z"),
        },
        git: {},
        github: {},
        roots: [fx.rootDir],
      };

      const suite = createFeedConformanceSuite();
      assert.deepEqual(suite.arms, FEED_CONFORMANCE_ARMS);
      const res = await suite.assert(provider, { ctx, cacheDirs: [fx.cacheDir] });
      assert.equal(res.ok, true);
      assert.equal(res.passed, FEED_CONFORMANCE_ARMS.length);
      assert.equal(res.failed, 0);

      const desc = provider.descriptor();
      assert.equal(desc.feedId, "monitor.sessions");
      assert.deepEqual(desc.commands, []);
      assert.deepEqual(
        desc.sources.map((s: { sourceId: string }) => s.sourceId),
        ["monitor.sessions", "monitor.quota", "monitor.cost"]
      );
    } finally {
      fx.cleanup();
    }
  });

  it("returns monitor.sessions, monitor.quota, and paged monitor.cost rows without prompt text or /home/ paths", async () => {
    const fx = makeFixtureRoot();
    try {
      const provider = feedMod.createClaudeMonitorFeedProvider();
      const ctx = {
        mode: "local" as const,
        clock: {
          nowIso: () => "2026-12-11T12:00:00.000Z",
          nowMs: () => Date.parse("2026-12-11T12:00:00.000Z"),
        },
        git: {},
        github: {},
        roots: [fx.rootDir],
      };

      const sessionsPage = await provider.snapshot("monitor.sessions", ctx);
      assert.equal(sessionsPage.rev, computeFeedRev(sessionsPage.rows));
      assert.equal(sessionsPage.rows.length, 2);

      const claudeRow = sessionsPage.rows.find(
        (r) => r.sessionId === "11111111-2222-3333-4444-555555555555"
      );
      assert.ok(claudeRow, "expected Claude Code session row");
      assert.equal(claudeRow.provider, "anthropic");
      assert.equal(claudeRow.repo, "chats");
      assert.equal(claudeRow.branch, "feat/session-feed");
      assert.equal(claudeRow.status, "done");
      assert.equal(claudeRow.startedAt, "2026-12-10T10:00:00.000Z");
      assert.equal(claudeRow.lastActivityAt, "2026-12-10T10:01:00.000Z");
      assert.equal(claudeRow.tokensIn, 1000);
      assert.equal(claudeRow.tokensOut, 250);
      assert.equal(claudeRow.cacheReadShare, 0.8);

      const agRow = sessionsPage.rows.find((r) => r.sessionId === "conv-ag-1");
      assert.ok(agRow, "expected Antigravity session row");
      assert.equal(agRow.provider, "antigravity");
      assert.equal(agRow.tokensIn, 2000);
      assert.equal(agRow.tokensOut, 500);
      assert.equal(agRow.cacheReadShare, 0.75);

      const quotaPage = await provider.snapshot("monitor.quota", ctx);
      assert.equal(quotaPage.rev, computeFeedRev(quotaPage.rows));
      const claudePool = quotaPage.rows.find((r) => r.poolId === "anthropic-claude");
      assert.ok(claudePool);
      assert.equal(claudePool.tier, "subscription");
      assert.equal(claudePool.usedTokens, 5250);
      assert.equal(claudePool.status, "healthy");
      assert.equal(typeof claudePool.usedShare, "number");
      assert.equal(typeof claudePool.headroom, "number");

      const costPage1 = await provider.page!("monitor.cost", { limit: 2, sort: { field: "day", direction: "asc" } }, ctx);
      assert.equal(costPage1.rows.length, 2);
      assert.ok(costPage1.nextCursor !== null);
      const costPage2 = await provider.page!(
        "monitor.cost",
        { limit: 2, sort: { field: "day", direction: "asc" }, cursor: costPage1.nextCursor },
        ctx
      );
      assert.equal(costPage2.rows.length, 1);
      assert.equal(costPage2.nextCursor, null);

      const filteredCost = await provider.page!(
        "monitor.cost",
        { filters: { lane: "W2" } },
        ctx
      );
      assert.equal(filteredCost.rows.length, 1);
      assert.equal(filteredCost.rows[0]!.day, "2026-12-10");
      assert.equal(filteredCost.rows[0]!.lane, "W2");

      assertNoSensitiveDataInRows(
        [...sessionsPage.rows, ...quotaPage.rows, ...costPage1.rows, ...costPage2.rows],
        ["SECRET_PROMPT_USER_TEXT", "SECRET_ASSISTANT_REPLY_TEXT", "SECRET_ANTIGRAVITY_PROMPT"]
      );

      // Prove the home-path guard itself rejects a planted /home/ string
      assert.throws(
        () => assertNoSensitiveDataInRows([{ repo: "/home/alice/secret-repo" }]),
        /\/home\//
      );
    } finally {
      fx.cleanup();
    }
  });

  it("sanitizes planted /home/ strings even when embedded in branch, repo, or lane fields", async () => {
    const fx = makeFixtureRoot();
    try {
      const leakyFile = path.join(fx.rootDir, "leaky-session.jsonl");
      fs.writeFileSync(
        leakyFile,
        JSON.stringify({
          type: "assistant",
          sessionId: "sess-leaky",
          requestId: "req-leak-1",
          timestamp: "2026-12-11T11:00:00.000Z",
          cwd: "/home/bob/work/private-repo",
          gitBranch: "fix-/home/bob/secret-branch",
          waveId: "/home/bob/lane",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            content: [{ type: "text", text: "PROMPT_LEAK_GUARD" }],
            usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0 },
          },
        }) + "\n",
        "utf8"
      );

      const provider = feedMod.createClaudeMonitorFeedProvider();
      const ctx = {
        mode: "local" as const,
        clock: {
          nowIso: () => "2026-12-11T12:00:00.000Z",
          nowMs: () => Date.parse("2026-12-11T12:00:00.000Z"),
        },
        git: {},
        github: {},
        roots: [fx.rootDir],
      };
      const sessions = await provider.snapshot("monitor.sessions", ctx);
      const cost = await provider.page!("monitor.cost", {}, ctx);
      assertNoSensitiveDataInRows([...sessions.rows, ...cost.rows], ["PROMPT_LEAK_GUARD"]);
    } finally {
      fx.cleanup();
    }
  });

  it("spawns `node dist/index.js feed --stdio` in plain Node (no tsx, no Ink/React) and emits one changed line when a session file grows", async () => {
    const fx = makeFixtureRoot();
    try {
      const distIndex = path.join(ROOT, "dist/index.js");
      assert.ok(fs.existsSync(distIndex), "dist/index.js must be built");

      // 1. Plain Node descriptor + module-load probe (no tsx, no react/ink)
      const child = spawn(process.execPath, [distIndex, "feed", "--stdio", "--root", fx.rootDir], {
        cwd: ROOT,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const lines: Record<string, unknown>[] = [];
      let buf = "";
      let stderr = "";
      const waiters: Array<(msg: Record<string, unknown>) => void> = [];

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const raw = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!raw) continue;
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const next = waiters.shift();
          if (next) next(parsed);
          else lines.push(parsed);
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      const nextLine = (timeoutMs = 5000): Promise<Record<string, unknown>> => {
        if (lines.length > 0) return Promise.resolve(lines.shift()!);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for stdio line. stderr=${stderr}`));
          }, timeoutMs);
          waiters.push((msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
        });
      };

      try {
        child.stdin.write(JSON.stringify({ id: 1, op: "descriptor" }) + "\n");
        const descMsg = await nextLine();
        assert.equal(descMsg.id, 1);
        assert.equal(descMsg.ok, true);
        assert.equal(validateFeedDescriptor(descMsg.result).valid, true);

        child.stdin.write(
          JSON.stringify({
            id: 2,
            op: "snapshot",
            sourceId: "monitor.sessions",
            ctx: { mode: "local", roots: [fx.rootDir] },
          }) + "\n"
        );
        const snap1 = await nextLine();
        assert.equal(snap1.id, 2);
        assert.equal(snap1.ok, true);
        const page1 = snap1.result as { rev: string; rows: Record<string, unknown>[] };
        assert.equal(validateFeedPage(page1).valid, true);

        // Grow the Claude session file with a new turn
        fs.appendFileSync(
          fx.claudeSessionFile,
          JSON.stringify({
            type: "assistant",
            sessionId: "11111111-2222-3333-4444-555555555555",
            requestId: "req-c-2",
            timestamp: "2026-12-10T10:05:00.000Z",
            waveId: "W2",
            message: {
              role: "assistant",
              model: "claude-sonnet-4",
              stop_reason: "end_turn",
              content: [],
              usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0 },
            },
          }) + "\n",
          "utf8"
        );

        const changedMsg = await nextLine();
        assert.equal(changedMsg.op, "changed");
        assert.equal(
          validateFeedChange({
            schema: changedMsg.schema,
            sourceIds: changedMsg.sourceIds,
            rev: changedMsg.rev,
          }).valid,
          true
        );
        assert.ok((changedMsg.sourceIds as string[]).includes("monitor.sessions"));

        // Allow brief coalesce window and confirm only ONE changed line was emitted
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(
          lines.filter((m) => m.op === "changed").length,
          0,
          "expected exactly one changed line for one file growth"
        );

        child.stdin.write(
          JSON.stringify({
            id: 3,
            op: "snapshot",
            sourceId: "monitor.sessions",
            ctx: { mode: "local", roots: [fx.rootDir] },
          }) + "\n"
        );
        const snap2 = await nextLine();
        const page2 = snap2.result as { rev: string; rows: Record<string, unknown>[] };
        assert.notEqual(page2.rev, page1.rev);
      } finally {
        child.stdin.end();
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once("exit", () => resolve());
        });
      }

      // 2. Also verify via kit's createStdioFeedAdapter (no tsx)
      const adapter = createStdioFeedAdapter(
        {
          id: "monitor.sessions",
          kind: "stdio",
          entry: process.execPath,
          args: [distIndex, "feed", "--stdio", "--root", fx.rootDir],
          enabled: true,
        },
        { baseBackoffMs: 50, maxBackoffMs: 200, requestTimeoutMs: 5000 }
      );
      try {
        const status = await adapter.start();
        assert.equal(status.available, true, status.reason ?? "");
        const desc = adapter.descriptor();
        assert.equal(desc?.feedId, "monitor.sessions");
        const page = await adapter.snapshot("monitor.sessions", {
          mode: "local",
          roots: [fx.rootDir],
        });
        assert.equal(validateFeedPage(page).valid, true);
      } finally {
        await adapter.stop();
      }
    } finally {
      fx.cleanup();
    }
  });

  it("has zero Ink, React, TTY, or worktree-derivation imports in src/feed/** and dist/index.js feed bootstrap", () => {
    const feedDir = path.join(ROOT, "src/feed");
    const files = fs.readdirSync(feedDir).filter((f) => f.endsWith(".ts"));
    assert.ok(files.length > 0);
    for (const f of files) {
      const src = fs.readFileSync(path.join(feedDir, f), "utf8");
      assert.doesNotMatch(src, /from\s+['"](?:ink|react|react-dom|@inkjs\/|fullscreen-ink|node:tty|tty)/);
      assert.doesNotMatch(src, /worktreeManager|WorktreeSelector|extractWorktreeName|parseWorktreeList|git\s+worktree/);
    }
    const distIndex = fs.readFileSync(path.join(ROOT, "dist/index.js"), "utf8");
    assert.doesNotMatch(distIndex, /^import\s+.*from\s+['"](?:react|ink|fullscreen-ink)/m);
  });

  it("F1: confines ctx.roots to configured server/--root directories and fails closed on outside requests", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmon-feed-f1-"));
    try {
      const allowedRoot = path.join(baseDir, "allowed");
      const allowedSub = path.join(allowedRoot, "sub");
      const outsideRoot = path.join(baseDir, "outside");
      fs.mkdirSync(allowedSub, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });

      fs.writeFileSync(
        path.join(allowedSub, "allowed.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "allowed-sub-sess",
          requestId: "req-allow-1",
          timestamp: "2026-12-11T10:00:00.000Z",
          message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 10, output_tokens: 5 } },
        }) + "\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(outsideRoot, "outside.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "ESCAPED_OUTSIDE_SESSION",
          requestId: "req-out-1",
          timestamp: "2026-12-11T10:00:00.000Z",
          message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 99, output_tokens: 99 } },
        }) + "\n",
        "utf8"
      );

      // Direct provider configured with roots: [allowedRoot] rejects outside roots on snapshot, page, and watch
      const confinedProvider = feedMod.createClaudeMonitorFeedProvider({ roots: [allowedRoot] });
      const baseCtx = {
        mode: "local" as const,
        clock: {
          nowIso: () => "2026-12-11T12:00:00.000Z",
          nowMs: () => Date.parse("2026-12-11T12:00:00.000Z"),
        },
        git: {},
        github: {},
      };
      await assert.rejects(
        () => confinedProvider.snapshot("monitor.sessions", { ...baseCtx, roots: [outsideRoot] }),
        /outside configured roots/i
      );
      await assert.rejects(
        () => confinedProvider.page("monitor.cost", {}, { ...baseCtx, roots: [path.join(allowedRoot, "..", "outside")] }),
        /outside configured roots/i
      );
      assert.throws(
        () => confinedProvider.watch(() => {}, { ...baseCtx, roots: [outsideRoot] }),
        /outside configured roots/i
      );
      const subPage = await confinedProvider.snapshot("monitor.sessions", { ...baseCtx, roots: [allowedSub] });
      assert.deepEqual(
        subPage.rows.map((r) => r.sessionId),
        ["allowed-sub-sess"]
      );

      // Stdio server with --root allowedRoot rejects outside roots and never leaks or re-targets watch
      const distIndex = path.join(ROOT, "dist/index.js");
      const child = spawn(process.execPath, [distIndex, "feed", "--stdio", "--root", allowedRoot], {
        cwd: ROOT,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const responses: Record<string, unknown>[] = [];
      let buf = "";
      const waiters: Array<(msg: Record<string, unknown>) => void> = [];
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const raw = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!raw) continue;
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const w = waiters.shift();
          if (w) w(parsed);
          else responses.push(parsed);
        }
      });
      const nextLine = (): Promise<Record<string, unknown>> =>
        responses.length > 0
          ? Promise.resolve(responses.shift()!)
          : new Promise((resolve, reject) => {
              const t = setTimeout(() => reject(new Error("Timed out waiting for stdio response")), 5000);
              waiters.push((m) => {
                clearTimeout(t);
                resolve(m);
              });
            });

      try {
        for (const [id, roots] of [
          [1, [outsideRoot]],
          [2, [path.join(allowedRoot, "..", "outside")]],
          [3, [allowedRoot, outsideRoot]],
        ] as const) {
          child.stdin.write(
            JSON.stringify({ id, op: "snapshot", sourceId: "monitor.sessions", ctx: { mode: "local", roots } }) + "\n"
          );
          const msg = await nextLine();
          assert.equal(msg.id, id);
          assert.equal(msg.ok, false);
          assert.match(String(msg.error), /outside configured roots/i);
          assert.equal(JSON.stringify(msg).includes("ESCAPED_OUTSIDE_SESSION"), false);
        }

        // Mutating outsideRoot must NOT trigger a changed notification
        fs.appendFileSync(path.join(outsideRoot, "outside.jsonl"), "{}\n", "utf8");
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(responses.filter((m) => m.op === "changed").length, 0);

        // Requesting a sub-root inside allowedRoot succeeds
        child.stdin.write(
          JSON.stringify({ id: 4, op: "snapshot", sourceId: "monitor.sessions", ctx: { mode: "local", roots: [allowedSub] } }) + "\n"
        );
        const okMsg = await nextLine();
        assert.equal(okMsg.id, 4);
        assert.equal(okMsg.ok, true);
        const rows = (okMsg.result as { rows: Record<string, unknown>[] }).rows;
        assert.deepEqual(
          rows.map((r) => r.sessionId),
          ["allowed-sub-sess"]
        );
      } finally {
        child.stdin.end();
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once("exit", () => resolve());
        });
      }

      // Stdio without --root also refuses arbitrary /tmp roots outside defaultTelemetryRoots()
      const emptyHome = path.join(baseDir, "empty-home");
      fs.mkdirSync(path.join(emptyHome, ".claude", "projects"), { recursive: true });
      const defaultChild = spawn(process.execPath, [distIndex, "feed", "--stdio"], {
        cwd: ROOT,
        env: { ...process.env, HOME: emptyHome },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let defaultOut = "";
      defaultChild.stdout.setEncoding("utf8");
      defaultChild.stdout.on("data", (c: string) => {
        defaultOut += c;
      });
      try {
        defaultChild.stdin.write(
          JSON.stringify({ id: 1, op: "snapshot", sourceId: "monitor.sessions", ctx: { mode: "local", roots: [outsideRoot] } }) + "\n"
        );
        defaultChild.stdin.end();
        await new Promise<void>((resolve) => defaultChild.once("exit", () => resolve()));
        const reply = JSON.parse(defaultOut.trim().split("\n")[0]!) as Record<string, unknown>;
        assert.equal(reply.ok, false);
        assert.match(String(reply.error), /outside configured roots/i);
        assert.equal(defaultOut.includes("ESCAPED_OUTSIDE_SESSION"), false);
      } finally {
        if (defaultChild.exitCode === null && defaultChild.signalCode === null) defaultChild.kill("SIGTERM");
      }
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("F2/F3/F4: redacts quota poolIds, encoded sourceRef paths, ~/ C:\\Users\\ /root/ paths, empty sessionIds, and swarm.lane", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmon-feed-privacy-"));
    try {
      const rootDir = path.join(baseDir, "root");
      const projDir = path.join(rootDir, "-home-filip-dev-fkalinski-secretproj");
      const bareHomeDir = path.join(rootDir, "-home-filip");
      fs.mkdirSync(projDir, { recursive: true });
      fs.mkdirSync(bareHomeDir, { recursive: true });

      fs.writeFileSync(
        path.join(rootDir, "quota-pools.json"),
        JSON.stringify({
          pools: [
            { poolId: "/home/filip/qpool", provider: "/Users/filip/prov", tier: "subscription", windowMs: 0, maxTokens: 1000 },
          ],
          observations: [{ poolId: "/home/filip/qpool", timestamp: 1765440000000, remainingPct: 80 }],
        }),
        "utf8"
      );

      fs.writeFileSync(
        path.join(projDir, "11111111-2222-3333-4444-555555555555.jsonl"),
        [
          {
            type: "assistant",
            sessionId: "/home/filip/evil-session-1",
            requestId: "req-p1",
            timestamp: "2026-12-11T10:00:00.000Z",
            quotaPool: "/home/filip/qpool2",
            message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 100, output_tokens: 20 } },
          },
          {
            type: "assistant",
            sessionId: "/home/filip/evil-session-2",
            requestId: "req-p2",
            timestamp: "2026-12-11T10:01:00.000Z",
            message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 100, output_tokens: 20 } },
          },
          {
            type: "assistant",
            sessionId: "~/secret/thing",
            requestId: "req-p3",
            timestamp: "2026-12-11T10:02:00.000Z",
            message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 100, output_tokens: 20 } },
          },
          {
            type: "assistant",
            sessionId: "C:\\Users\\bob\\secret-session",
            requestId: "req-p4",
            timestamp: "2026-12-11T10:03:00.000Z",
            message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 100, output_tokens: 20 } },
          },
          {
            type: "assistant",
            sessionId: "/root/secret-session",
            requestId: "req-p5",
            timestamp: "2026-12-11T10:04:00.000Z",
            message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 100, output_tokens: 20 } },
          },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n",
        "utf8"
      );

      fs.writeFileSync(
        path.join(bareHomeDir, "22222222-3333-4444-5555-666666666666.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "22222222-3333-4444-5555-666666666666",
          requestId: "req-bare",
          timestamp: "2026-12-11T10:05:00.000Z",
          message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 50, output_tokens: 10 } },
        }) + "\n",
        "utf8"
      );

      // OTel / Swarm telemetry lines testing swarm.lane sanitization
      fs.writeFileSync(
        path.join(rootDir, "swarm-lane.jsonl"),
        [
          {
            requestId: "sw-lane-1",
            timestamp: "2026-12-11T09:00:00.000Z",
            provider: "anthropic",
            model: "claude-sonnet-4",
            attributes: { "swarm.lane": "/home/alice/secret-lane" },
            tokens: { input: 100, output: 10, cacheRead: 0, cacheCreate: 0 },
          },
          {
            requestId: "sw-lane-2",
            timestamp: "2026-12-11T09:01:00.000Z",
            provider: "anthropic",
            model: "claude-sonnet-4",
            attributes: { "swarm.lane": "user alice free text prompt" },
            tokens: { input: 100, output: 10, cacheRead: 0, cacheCreate: 0 },
          },
          {
            requestId: "sw-lane-3",
            timestamp: "2026-12-11T09:02:00.000Z",
            provider: "anthropic",
            model: "claude-sonnet-4",
            attributes: { "swarm.lane": "~/tilde-lane" },
            tokens: { input: 100, output: 10, cacheRead: 0, cacheCreate: 0 },
          },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n",
        "utf8"
      );

      const provider = feedMod.createClaudeMonitorFeedProvider({ roots: [rootDir] });
      const ctx = {
        mode: "local" as const,
        clock: {
          nowIso: () => "2026-12-11T12:00:00.000Z",
          nowMs: () => Date.parse("2026-12-11T12:00:00.000Z"),
        },
        git: {},
        github: {},
        roots: [rootDir],
      };

      const sessions = await provider.snapshot("monitor.sessions", ctx);
      const quota = await provider.snapshot("monitor.quota", ctx);
      const cost = await provider.page!("monitor.cost", {}, ctx);

      // F4: 6 distinct non-empty session IDs (no "" collisions)
      assert.equal(sessions.rows.length, 6);
      const sessionIds = sessions.rows.map((r) => String(r.sessionId));
      assert.equal(new Set(sessionIds).size, 6);
      for (const sid of sessionIds) {
        assert.ok(sid.length > 0);
      }

      // F2: quota pools redacted without raw path fallback
      const hashedPools = quota.rows.filter((row) => /^pool-[0-9a-f]{12}$/.test(String(row.poolId)));
      assert.equal(hashedPools.length, 2);

      // F3: sourceRefs[].path must not expose -home-<user> or username directory structure
      const allSourceRefs = [...sessions.sourceRefs, ...quota.sourceRefs, ...cost.sourceRefs];
      assert.ok(allSourceRefs.length > 0);
      const refsJson = JSON.stringify(allSourceRefs);
      assert.equal(refsJson.includes("-home-"), false, `sourceRefs leaked -home-: ${refsJson}`);
      assert.equal(refsJson.includes("filip"), false, `sourceRefs leaked username: ${refsJson}`);
      assert.equal(refsJson.includes("dev-fkalinski"), false, `sourceRefs leaked directory layout: ${refsJson}`);

      // F2/F3/F4: No sensitive strings anywhere in rows or sourceRefs
      assertNoSensitiveDataInRows(
        [...sessions.rows, ...quota.rows, ...cost.rows],
        ["filip", "qpool", "evil-session", "secret-session", "secret-lane", "free text prompt", "tilde-lane", "bob", "alice"]
      );
      const hashedLanes = cost.rows.filter((r) => /^lane-[0-9a-f]{12}$/.test(String(r.lane)));
      assert.equal(hashedLanes.length, 3);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("F6: handles a symlinked root cleanly while still blocking symlinks inside a root escaping outside", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmon-feed-f6-"));
    try {
      const realRoot = path.join(baseDir, "fix");
      const linkRoot = path.join(baseDir, "fixlink");
      const outside = path.join(baseDir, "outside");
      fs.mkdirSync(path.join(realRoot, "sub"), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });

      fs.writeFileSync(
        path.join(realRoot, "sub", "inside.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "inside-symlinked-root",
          requestId: "req-in-1",
          timestamp: "2026-12-11T10:00:00.000Z",
          message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 42, output_tokens: 8 } },
        }) + "\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(outside, "out.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "ESCAPED_VIA_INNER_SYMLINK",
          requestId: "req-esc-1",
          timestamp: "2026-12-11T10:00:00.000Z",
          message: { role: "assistant", model: "claude-sonnet-4", content: [], usage: { input_tokens: 99, output_tokens: 99 } },
        }) + "\n",
        "utf8"
      );

      // Symlink root itself -> valid
      fs.symlinkSync(realRoot, linkRoot, "dir");
      // Symlinks inside root pointing outside -> must be blocked
      fs.symlinkSync(outside, path.join(realRoot, "escdir"), "dir");
      fs.symlinkSync(path.join(outside, "out.jsonl"), path.join(realRoot, "sub", "link.jsonl"), "file");

      const provider = feedMod.createClaudeMonitorFeedProvider({ roots: [linkRoot] });
      const page = await provider.snapshot("monitor.sessions", {
        mode: "local",
        clock: {
          nowIso: () => "2026-12-11T12:00:00.000Z",
          nowMs: () => Date.parse("2026-12-11T12:00:00.000Z"),
        },
        git: {},
        github: {},
        roots: [linkRoot],
      });

      assert.deepEqual(
        page.rows.map((r) => r.sessionId),
        ["inside-symlinked-root"]
      );
      assert.ok(page.sourceRefs.length > 0);
      assert.equal(JSON.stringify(page).includes("ESCAPED_VIA_INNER_SYMLINK"), false);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
