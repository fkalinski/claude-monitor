import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { AgentState, WorktreeInfo } from "../types.js";
import { calculateCost } from "../pricing.js";
import { agentMatchesWorktree } from "../store.js";

const execFileAsync = promisify(execFile);

export interface WorktreeSummary {
  worktree: WorktreeInfo;
  totalAgents: number;
  activeAgents: number;
  totalTokens: number;
  totalCostUsd: number;
}

function finalizeWorktree(wt: Partial<WorktreeInfo>, currentDir: string): WorktreeInfo {
  if (!wt.path) {
    throw new Error("Worktree path is required");
  }
  const resolvedWt = path.resolve(wt.path);
  const resolvedCwd = path.resolve(currentDir);
  const isCurrent =
    resolvedCwd === resolvedWt || resolvedCwd.startsWith(resolvedWt + path.sep);

  return {
    path: wt.path,
    name: path.basename(wt.path) || wt.path,
    branch: wt.branch || (wt.isBare ? "(bare)" : "(unknown)"),
    head: wt.head || "",
    isCurrent,
    ...(wt.isBare ? { isBare: true } : {}),
  };
}

/**
 * Parses `git worktree list --porcelain` output into `WorktreeInfo[]`.
 * Harvested from `@modular-react/orchestrator` worktreeManager patterns.
 */
export function parseWorktreeList(output: string, currentDir = process.cwd()): WorktreeInfo[] {
  const worktrees: WorktreeInfo[] = [];
  const lines = output.split(/\r?\n/);
  let current: Partial<WorktreeInfo> = {};

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line) {
      if (current.path) {
        worktrees.push(finalizeWorktree(current, currentDir));
        current = {};
      }
      continue;
    }

    if (line.startsWith("worktree ")) {
      if (current.path) {
        worktrees.push(finalizeWorktree(current, currentDir));
      }
      current = { path: line.slice("worktree ".length).trim() };
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.branch = "(detached)";
    } else if (line === "bare") {
      current.isBare = true;
    }
  }

  if (current.path) {
    worktrees.push(finalizeWorktree(current, currentDir));
  }

  return worktrees;
}

/** Discovers git worktrees for `cwd` without mutating repository state. */
export async function discoverWorktrees(cwd = process.cwd()): Promise<WorktreeInfo[]> {
  try {
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd,
      timeout: 3000,
    });
    return parseWorktreeList(stdout, cwd);
  } catch {
    return [];
  }
}

export async function getCurrentWorktree(cwd = process.cwd()): Promise<WorktreeInfo | null> {
  const worktrees = await discoverWorktrees(cwd);
  return worktrees.find((wt) => wt.isCurrent) ?? null;
}

/** Matches an agent to its discovered git worktree using path prefix, worktreeName, or branch. */
export function matchAgentWorktree(
  agent: Pick<AgentState, "cwd" | "gitBranch" | "worktreeName">,
  worktrees: readonly WorktreeInfo[]
): WorktreeInfo | null {
  if (worktrees.length === 0) return null;

  if (agent.cwd) {
    const normalizedCwd = path.resolve(agent.cwd);
    let bestMatch: WorktreeInfo | null = null;
    let bestLen = -1;
    for (const wt of worktrees) {
      const normalizedWt = path.resolve(wt.path);
      if (
        (normalizedCwd === normalizedWt || normalizedCwd.startsWith(normalizedWt + path.sep)) &&
        normalizedWt.length > bestLen
      ) {
        bestMatch = wt;
        bestLen = normalizedWt.length;
      }
    }
    if (bestMatch) return bestMatch;
  }

  if (agent.worktreeName) {
    const byName = worktrees.find((wt) => wt.name === agent.worktreeName);
    if (byName) return byName;
  }

  if (agent.gitBranch) {
    const byBranch = worktrees.find(
      (wt) => wt.branch !== "(detached)" && wt.branch !== "(unknown)" && wt.branch === agent.gitBranch
    );
    if (byBranch) return byBranch;
  }

  return null;
}

/** Aggregates agent count, active count, token volume, and USD cost per discovered worktree. */
export function summarizeWorktrees(
  worktrees: readonly WorktreeInfo[],
  agents: Iterable<AgentState>
): WorktreeSummary[] {
  const agentList = Array.from(agents);
  return worktrees.map((wt) => {
    const matching = agentList.filter((a) => agentMatchesWorktree(a, wt.path, worktrees));
    const activeAgents = matching.filter((a) => a.status === "running" || a.status === "idle").length;
    const totalTokens = matching.reduce((sum, a) => sum + a.tokens.input + a.tokens.output, 0);
    const totalCostUsd = matching.reduce((sum, a) => sum + calculateCost(a.tokens, a.model), 0);
    return {
      worktree: wt,
      totalAgents: matching.length,
      activeAgents,
      totalTokens,
      totalCostUsd,
    };
  });
}
