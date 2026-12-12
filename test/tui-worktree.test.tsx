import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { cleanup, render } from "ink-testing-library";
import { App } from "../src/components/App.js";
import { WorktreeSelector } from "../src/components/WorktreeSelector.js";
import { parseWorktreeList, matchAgentWorktree } from "../src/components/worktreeManager.js";
import { appReducer, initialState } from "../src/store.js";
import { extractWorktreeName } from "../src/parser.js";
import { enableFlickerFreeRendering, disableFlickerFreeRendering } from "../src/flicker-free.js";
import type { AgentState, AppState, WorktreeInfo } from "../src/types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

afterEach(() => {
  cleanup();
  disableFlickerFreeRendering();
});

async function waitForFrame(
  lastFrame: () => string | undefined,
  predicate: (frame: string) => boolean,
  description: string,
  timeoutMs = 2000
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const frame = lastFrame() ?? "";
    if (predicate(frame)) {
      // Allow React passive effects (Ink's useInput subscription) to flush before the next stdin write.
      await new Promise((resolve) => setTimeout(resolve, 25));
      return lastFrame() ?? frame;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}. Last frame:\n${frame}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeAgent(overrides: Partial<AgentState>): AgentState {
  const now = Date.now();
  return {
    id: "agent-1",
    slug: "slug-1",
    model: "claude-sonnet-4",
    status: "running",
    startTime: now - 5_000,
    lastActivityTime: now,
    tokens: { input: 50_000, output: 5_000, cacheRead: 100_000, cacheCreate: 0 },
    currentActivity: "Editing files",
    recentEvents: [],
    taskDescription: "Implement telemetry slice",
    turnCount: 3,
    toolCallCount: 4,
    seenRequestIds: new Set(),
    jsonlPath: "/tmp/agent-1.jsonl",
    projectName: "claude-monitor",
    toolStats: new Map(),
    errorCount: 0,
    lastToolName: "Edit",
    tokenSnapshots: [10_000, 30_000, 55_000],
    tokenSnapshotTime: now,
    lastContextSize: 150_000,
    sessionId: "sess-1",
    isParent: false,
    agentName: "",
    subagentType: "",
    teamName: "",
    unreadMessages: 0,
    cwd: "/workspace/claude-monitor",
    gitBranch: "master",
    worktreeName: "",
    ...overrides,
  };
}

function makeSampleWorktrees(): WorktreeInfo[] {
  return [
    {
      path: "/workspace/claude-monitor",
      name: "claude-monitor",
      branch: "master",
      head: "11cd574000000000000000000000000000000000",
      isCurrent: false,
    },
    {
      path: "/workspace/claude-monitor-w1b",
      name: "claude-monitor-w1b",
      branch: "feat/w1b-cmon",
      head: "fa5835e000000000000000000000000000000000",
      isCurrent: true,
    },
  ];
}

describe("claude-monitor Ring-2 TUI worktree monitoring & flicker-free rendering (FB-CLAUDE-003)", () => {
  it("parses git worktree list --porcelain output including main, feature, detached, and bare entries", () => {
    const porcelain = [
      "worktree /srv/repos/claude-monitor",
      "HEAD 11cd574111111111111111111111111111111111",
      "branch refs/heads/master",
      "",
      "worktree /srv/repos/claude-monitor-w1b",
      "HEAD fa5835e222222222222222222222222222222222",
      "branch refs/heads/feat/w1b-cmon",
      "",
      "worktree /srv/repos/claude-monitor-det",
      "HEAD abcdef1234567890abcdef1234567890abcdef12",
      "detached",
      "",
      "worktree /srv/repos/claude-monitor.git",
      "bare",
      "",
    ].join("\n");

    const parsed = parseWorktreeList(porcelain, "/srv/repos/claude-monitor-w1b/src");
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0]!.branch, "master");
    assert.equal(parsed[0]!.isCurrent, false);
    assert.equal(parsed[1]!.name, "claude-monitor-w1b");
    assert.equal(parsed[1]!.branch, "feat/w1b-cmon");
    assert.equal(parsed[1]!.isCurrent, true);
    assert.equal(parsed[2]!.branch, "(detached)");
    assert.equal(parsed[3]!.isBare, true);
    assert.equal(parsed[3]!.branch, "(bare)");
  });

  it("extracts worktree names from .claude/worktrees, .worktrees, and matches agent CWDs", () => {
    assert.equal(extractWorktreeName("/srv/repo/.claude/worktrees/wt-alpha"), "wt-alpha");
    assert.equal(extractWorktreeName("/srv/repo/.worktrees/feat-x"), "feat-x");
    assert.equal(extractWorktreeName("/srv/repo/worktrees/hotfix"), "hotfix");

    const worktrees = makeSampleWorktrees();
    const matched = matchAgentWorktree(
      { cwd: "/workspace/claude-monitor-w1b/src/components", gitBranch: "", worktreeName: "" },
      worktrees
    );
    assert.equal(matched?.name, "claude-monitor-w1b");
    assert.equal(matched?.branch, "feat/w1b-cmon");
  });

  it("renders WorktreeSelector overlay with agent counts, costs, branch, and cursor indicator", () => {
    const worktrees = makeSampleWorktrees();
    const agents = [
      makeAgent({
        id: "ag-main111",
        cwd: "/workspace/claude-monitor",
        gitBranch: "master",
        worktreeName: "",
      }),
      makeAgent({
        id: "ag-w1b222",
        cwd: "/workspace/claude-monitor-w1b/src",
        gitBranch: "feat/w1b-cmon",
        worktreeName: "claude-monitor-w1b",
      }),
    ];

    const { lastFrame } = render(
      <WorktreeSelector
        worktrees={worktrees}
        agents={agents}
        selectedWorktreePath="/workspace/claude-monitor-w1b"
        selectedIndex={2}
      />
    );

    const frame = lastFrame() ?? "";
    assert.match(frame, /Select Worktree Filter \(2 discovered\)/);
    assert.match(frame, /All Worktrees/);
    assert.match(frame, /claude-monitor \(master\)/);
    assert.match(frame, /❯\s+claude-monitor-w1b \(feat\/w1b-cmon\)/);
    assert.match(frame, /\* current/);
    assert.match(frame, /\[active\]/);
  });

  it("supports interactive App keyboard workflow: open selector (w), filter worktree, inspect gitBranch details, cycle sort, and clear filter", async () => {
    const worktrees = makeSampleWorktrees();
    let state: AppState = initialState();
    state = appReducer(state, {
      type: "AGENT_DISCOVERED",
      agent: {
        agentId: "main-ag1",
        jsonlPath: "/tmp/main.jsonl",
        projectName: "claude-monitor",
        sessionId: "sess-main",
      },
    });
    state = appReducer(state, {
      type: "AGENT_DISCOVERED",
      agent: {
        agentId: "w1b-ag2",
        jsonlPath: "/tmp/w1b.jsonl",
        projectName: "claude-monitor",
        sessionId: "sess-w1b",
      },
    });
    state = appReducer(state, {
      type: "AGENT_LINE",
      agentId: "main-ag1",
      line: {
        type: "user",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Main branch verification task" },
        // @ts-expect-error top-level JSONL metadata fields
        cwd: "/workspace/claude-monitor",
        gitBranch: "master",
      },
    });
    state = appReducer(state, {
      type: "AGENT_LINE",
      agentId: "w1b-ag2",
      line: {
        type: "user",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "W1b telemetry kernel worktree task" },
        // @ts-expect-error top-level JSONL metadata fields
        cwd: "/workspace/claude-monitor-w1b",
        gitBranch: "feat/w1b-cmon",
      },
    });

    const { lastFrame, stdin } = render(
      <App
        onExit={() => {}}
        initialStateOverride={state}
        initialWorktrees={worktrees}
        disableWatchers
        screenSize={{ width: 110, height: 28 }}
      />
    );

    const initialOutput = await waitForFrame(
      lastFrame,
      (frame) =>
        /Main branch verification task/.test(frame) &&
        /W1b telemetry kernel worktree task/.test(frame) &&
        /\[wt:feat\/w1b-cmon\]/.test(frame),
      "initial App render with worktree tags"
    );
    assert.match(initialOutput, /Main branch verification task/);
    assert.match(initialOutput, /W1b telemetry kernel worktree task/);
    assert.match(initialOutput, /\[wt:feat\/w1b-cmon\]/);

    // Press 'w' to open WorktreeSelector
    stdin.write("w");
    await waitForFrame(lastFrame, (frame) => /Select Worktree Filter/.test(frame), "WorktreeSelector open");

    // Navigate down twice to claude-monitor-w1b and select with Enter
    stdin.write("j");
    await waitForFrame(
      lastFrame,
      (frame) => /❯\s+claude-monitor \(master\)/.test(frame),
      "WorktreeSelector cursor on claude-monitor"
    );
    stdin.write("j");
    await waitForFrame(
      lastFrame,
      (frame) => /❯\s+claude-monitor-w1b \(feat\/w1b-cmon\)/.test(frame),
      "WorktreeSelector cursor on claude-monitor-w1b"
    );
    stdin.write("\r");
    const filteredOutput = await waitForFrame(
      lastFrame,
      (frame) => /wt:claude-monitor-w1b/.test(frame) && !/Main branch verification task/.test(frame),
      "filtered worktree output"
    );
    assert.doesNotMatch(filteredOutput, /Main branch verification task/);
    assert.match(filteredOutput, /W1b telemetry kernel worktree task/);
    assert.match(filteredOutput, /wt:claude-monitor-w1b/);

    // Press Enter to open DetailPanel and verify Git + Worktree metadata
    stdin.write("\r");
    const detailOutput = await waitForFrame(
      lastFrame,
      (frame) => /Branch:\s+feat\/w1b-cmon/.test(frame) && /Worktree:\s+claude-monitor-w1b \(fa5835e\)/.test(frame),
      "DetailPanel open with Git + Worktree metadata"
    );
    assert.match(detailOutput, /Branch:\s+feat\/w1b-cmon/);
    assert.match(detailOutput, /Worktree:\s+claude-monitor-w1b \(fa5835e\)/);

    // Close detail panel with Esc, then verify 's' cycles through branch sort
    stdin.write("\x1B");
    await waitForFrame(
      lastFrame,
      (frame) => !/Branch:\s+feat\/w1b-cmon/.test(frame),
      "DetailPanel closed"
    );
    for (const [label, pattern] of [
      ["Tokens", /sort:Tokens\b/],
      ["Activity", /sort:Activ/],
      ["Cost", /sort:Cost\b/],
      ["Errors", /sort:Errors\b/],
      ["Branch", /sort:Branch\b/],
    ] as const) {
      stdin.write("s");
      await waitForFrame(lastFrame, (frame) => pattern.test(frame), `sort:${label}`);
    }
    assert.match(lastFrame() ?? "", /sort:Branch/);

    // Esc clears active worktree filter when detail panel is closed
    stdin.write("\x1B");
    const restoredOutput = await waitForFrame(
      lastFrame,
      (frame) =>
        /Main branch verification task/.test(frame) &&
        /W1b telemetry kernel worktree task/.test(frame),
      "restored output after clearing worktree filter"
    );
    assert.match(restoredOutput, /Main branch verification task/);
    assert.match(restoredOutput, /W1b telemetry kernel worktree task/);
  });

  it("rewrites Ink erase frames into DEC synchronized updates via src/flicker-free.ts", () => {
    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    try {
      enableFlickerFreeRendering();

      // Ink log-update eraseLines pattern
      process.stdout.write("\x1B[2K\x1B[1A\x1B[2K\x1B[Gline1\nline2");
      assert.equal(writes.length, 1);
      assert.ok(writes[0]!.startsWith("\x1B[?2026h\x1B[H"));
      assert.ok(writes[0]!.includes("line1\x1B[K\nline2"));
      assert.ok(writes[0]!.endsWith("\x1B[0J\x1B[?2026l"));

      // Fullscreen clear pattern
      process.stdout.write("\x1B[2J\x1B[3J\x1B[Hscreen");
      assert.equal(writes.length, 2);
      assert.equal(writes[1], "\x1B[?2026h\x1B[Hscreen\x1B[0J\x1B[?2026l");

      // Non-erase write passes through unchanged
      process.stdout.write("plain-text");
      assert.equal(writes[2], "plain-text");
    } finally {
      disableFlickerFreeRendering();
      process.stdout.write = originalWrite;
    }
  });

  it("maintains Ring-0 purity (0 React/Ink in kernel) and 0 hardcoded home paths", () => {
    const kernelFiles = fs
      .readdirSync(path.join(ROOT, "src/kernel"))
      .filter((f) => f.endsWith(".ts"))
      .map((f) => path.join(ROOT, "src/kernel", f));

    const homePathPrefixRe = new RegExp(["", "Users", ""].join("/"));
    for (const file of kernelFiles) {
      const content = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(
        content,
        /from\s+['"](?:react|ink|@inkjs|fullscreen-ink|@cm3\/|@core\/|@platform\/)/,
        `Ring-0 violation in ${file}`
      );
      assert.doesNotMatch(content, homePathPrefixRe, `Hardcoded user home path in ${file}`);
    }

    const tuiWorktreeFiles = [
      path.join(ROOT, "src/components/worktreeManager.ts"),
      path.join(ROOT, "src/components/useWorktrees.ts"),
      path.join(ROOT, "src/components/WorktreeSelector.tsx"),
      path.join(ROOT, "test/tui-worktree.test.tsx"),
    ];
    for (const file of tuiWorktreeFiles) {
      const content = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(content, homePathPrefixRe, `Hardcoded user home path in ${file}`);
    }
  });
});
