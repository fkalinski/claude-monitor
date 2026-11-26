import type {
  AppState,
  AppAction,
  AgentState,
  JsonlLine,
  ToolStats,
  TreeItem,
  WorktreeInfo,
} from "./types.js";
import {
  extractActivity,
  extractTaskDescription,
  extractTokens,
  extractSpawnInfo,
  extractTeamName,
  extractWorktreeName,
} from "./parser.js";
import { calculateCost } from "./pricing.js";

const MAX_EVENTS = 50;
const IDLE_THRESHOLD_MS = 15_000;
const SNAPSHOT_INTERVAL_MS = 20_000;
const MAX_SNAPSHOTS = 12;

export function initialState(): AppState {
  return {
    agents: new Map(),
    selectedIndex: 0,
    detailOpen: false,
    viewMode: "live",
    showCompleted: true,
    sortBy: "time",
    filterText: "",
    filterActive: false,
    treeView: false,
    collapsedSessions: new Set(),
    spawnInfo: new Map(),
    teamData: new Map(),
    worktrees: [],
    selectedWorktree: null,
  };
}

export function agentMatchesWorktree(
  agent: Pick<AgentState, "cwd" | "gitBranch" | "worktreeName">,
  worktreePath: string,
  worktrees: readonly WorktreeInfo[]
): boolean {
  const normalizedTarget = worktreePath.replace(/[\\/]+$/, "");
  const normalizedCwd = agent.cwd.replace(/[\\/]+$/, "");
  if (
    normalizedCwd &&
    (normalizedCwd === normalizedTarget ||
      normalizedCwd.startsWith(normalizedTarget + "/") ||
      normalizedCwd.startsWith(normalizedTarget + "\\"))
  ) {
    return true;
  }
  const wt = worktrees.find((w) => w.path === worktreePath);
  if (wt) {
    if (agent.worktreeName && agent.worktreeName === wt.name) return true;
    if (
      agent.gitBranch &&
      wt.branch !== "(detached)" &&
      wt.branch !== "(unknown)" &&
      wt.branch !== "(bare)" &&
      agent.gitBranch === wt.branch
    ) {
      return true;
    }
  }
  return agent.worktreeName === worktreePath;
}

function resolveWorktreeForCwd(cwd: string, worktrees: readonly WorktreeInfo[]): WorktreeInfo | null {
  if (!cwd || worktrees.length === 0) return null;
  const normalizedCwd = cwd.replace(/[\\/]+$/, "");
  let best: WorktreeInfo | null = null;
  let bestLen = -1;
  for (const wt of worktrees) {
    const normalizedWt = wt.path.replace(/[\\/]+$/, "");
    if (
      (normalizedCwd === normalizedWt ||
        normalizedCwd.startsWith(normalizedWt + "/") ||
        normalizedCwd.startsWith(normalizedWt + "\\")) &&
      normalizedWt.length > bestLen
    ) {
      best = wt;
      bestLen = normalizedWt.length;
    }
  }
  return best;
}

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "AGENT_DISCOVERED": {
      const { agentId, jsonlPath, projectName, sessionId } = action.agent;
      if (state.agents.has(agentId)) return state;
      const agents = new Map(state.agents);
      agents.set(agentId, {
        id: agentId,
        slug: "",
        model: "",
        status: "running",
        startTime: Date.now(),
        lastActivityTime: Date.now(),
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
        currentActivity: "Starting...",
        recentEvents: [],
        taskDescription: "",
        turnCount: 0,
        toolCallCount: 0,
        seenRequestIds: new Set(),
        jsonlPath,
        projectName,
        toolStats: new Map(),
        errorCount: 0,
        lastToolName: "",
        tokenSnapshots: [],
        tokenSnapshotTime: Date.now(),
        lastContextSize: 0,
        sessionId,
        isParent: action.agent.isParent ?? false,
        agentName: "",
        subagentType: "",
        teamName: "",
        unreadMessages: 0,
        cwd: "",
        gitBranch: "",
        worktreeName: "",
      });
      return { ...state, agents };
    }

    case "AGENT_LINE": {
      const agent = state.agents.get(action.agentId);
      if (!agent) return state;

      const updated = processLine(agent, action.line, state.worktrees);
      if (updated === agent) return state;

      const agents = new Map(state.agents);
      agents.set(action.agentId, updated);
      let spawnInfo = state.spawnInfo;

      // Extract spawn info and team name from parent agent lines
      if (updated.isParent && updated.sessionId) {
        const spawns = extractSpawnInfo(action.line);
        const teamName = extractTeamName(action.line);

        if (spawns.length > 0) {
          spawnInfo = new Map(spawnInfo);
          const existing = spawnInfo.get(updated.sessionId) ?? [];
          spawnInfo.set(updated.sessionId, [...existing, ...spawns]);

          // Match spawn info to children by spawn order
          const allSpawns = spawnInfo.get(updated.sessionId)!;
          const children = Array.from(agents.values())
            .filter((a) => a.sessionId === updated.sessionId && !a.isParent)
            .sort((a, b) => a.startTime - b.startTime);
          for (let i = 0; i < Math.min(children.length, allSpawns.length); i++) {
            const child = children[i]!;
            const info = allSpawns[i]!;
            if (!child.agentName && info.agentName) {
              agents.set(child.id, {
                ...agents.get(child.id)!,
                agentName: info.agentName,
                subagentType: info.subagentType,
                teamName: info.teamName,
              });
            }
          }
        }

        if (teamName) {
          agents.set(action.agentId, {
            ...agents.get(action.agentId)!,
            teamName,
          });
        }
      }

      return { ...state, agents, spawnInfo };
    }

    case "AGENT_REMOVED": {
      const agent = state.agents.get(action.agentId);
      if (!agent) return state;
      const agents = new Map(state.agents);
      agents.set(action.agentId, {
        ...agent,
        status: "done",
        currentActivity: "Completed",
      });
      return { ...state, agents };
    }

    case "TICK": {
      let changed = false;
      const now = Date.now();
      const agents = new Map(state.agents);
      for (const [id, agent] of agents) {
        if (agent.status === "running") {
          const elapsed = now - agent.lastActivityTime;
          if (elapsed > IDLE_THRESHOLD_MS) {
            agents.set(id, { ...agent, status: "idle" });
            changed = true;
          }
        }
        // Token snapshots every 20s for sparklines
        if (agent.status === "running" || agent.status === "idle") {
          if (now - agent.tokenSnapshotTime >= SNAPSHOT_INTERVAL_MS) {
            const total = agent.tokens.input + agent.tokens.output;
            const snapshots = [...agent.tokenSnapshots, total];
            if (snapshots.length > MAX_SNAPSHOTS) {
              snapshots.splice(0, snapshots.length - MAX_SNAPSHOTS);
            }
            agents.set(id, { ...agents.get(id)!, tokenSnapshots: snapshots, tokenSnapshotTime: now });
            changed = true;
          }
        }
      }
      return changed ? { ...state, agents } : state;
    }

    case "SELECT_NEXT": {
      const listLen = state.treeView
        ? getTreeItems(state).length
        : getSortedAgentList(state).length;
      if (listLen === 0) return state;
      return {
        ...state,
        selectedIndex: Math.min(state.selectedIndex + 1, listLen - 1),
      };
    }

    case "SELECT_PREV": {
      return {
        ...state,
        selectedIndex: Math.max(state.selectedIndex - 1, 0),
      };
    }

    case "TOGGLE_DETAIL":
      return { ...state, detailOpen: !state.detailOpen };

    case "CLOSE_DETAIL":
      return { ...state, detailOpen: false };

    case "TOGGLE_VIEW":
      return {
        ...state,
        viewMode: state.viewMode === "live" ? "history" : "live",
        detailOpen: false,
        selectedIndex: 0,
      };

    case "TOGGLE_COMPLETED":
      return { ...state, showCompleted: !state.showCompleted, selectedIndex: 0 };

    case "CYCLE_SORT": {
      const order: Array<AppState["sortBy"]> = ["time", "tokens", "activity", "cost", "errors", "branch"];
      const idx = order.indexOf(state.sortBy);
      return { ...state, sortBy: order[(idx + 1) % order.length]! };
    }

    case "SET_HISTORY_AGENTS":
      return { ...state, agents: action.agents, selectedIndex: 0, viewMode: "history" };

    case "START_FILTER":
      return { ...state, filterActive: true, filterText: "" };

    case "UPDATE_FILTER":
      return { ...state, filterText: action.text, selectedIndex: 0 };

    case "CLEAR_FILTER":
      return { ...state, filterActive: false, filterText: "" };

    case "TOGGLE_TREE":
      return { ...state, treeView: !state.treeView, selectedIndex: 0 };

    case "TOGGLE_COLLAPSE": {
      const collapsed = new Set(state.collapsedSessions);
      if (collapsed.has(action.sessionId)) {
        collapsed.delete(action.sessionId);
      } else {
        collapsed.add(action.sessionId);
      }
      return { ...state, collapsedSessions: collapsed };
    }

    case "TEAM_DATA_LOADED": {
      const teamData = new Map(state.teamData);
      teamData.set(action.sessionId, action.data);
      // Update unread message counts on matching agents
      const agents = new Map(state.agents);
      for (const [id, agent] of agents) {
        if (agent.sessionId === action.sessionId && agent.agentName) {
          const messages = action.data.inbox.get(agent.agentName);
          const unread = messages?.filter((m) => !m.read).length ?? 0;
          if (unread !== agent.unreadMessages) {
            agents.set(id, { ...agent, unreadMessages: unread });
          }
        }
      }
      return { ...state, teamData, agents };
    }

    case "SET_WORKTREES": {
      const agents = new Map(state.agents);
      let agentsChanged = false;
      for (const [id, agent] of agents) {
        const matched = resolveWorktreeForCwd(agent.cwd, action.worktrees);
        if (!matched) continue;
        const nextWtName = agent.worktreeName || matched.name;
        const nextBranch =
          agent.gitBranch ||
          (matched.branch !== "(detached)" && matched.branch !== "(unknown)" && matched.branch !== "(bare)"
            ? matched.branch
            : "");
        if (nextWtName !== agent.worktreeName || nextBranch !== agent.gitBranch) {
          agents.set(id, { ...agent, worktreeName: nextWtName, gitBranch: nextBranch });
          agentsChanged = true;
        }
      }
      return { ...state, worktrees: action.worktrees, ...(agentsChanged ? { agents } : {}) };
    }

    case "SELECT_WORKTREE":
      return { ...state, selectedWorktree: action.worktreePath, selectedIndex: 0 };

    default:
      return state;
  }
}

function processLine(agent: AgentState, line: JsonlLine, worktrees: readonly WorktreeInfo[] = []): AgentState {
  const now = line.timestamp ? new Date(line.timestamp).getTime() : Date.now();

  // Extract slug, model, and sessionId from the line metadata
  const slug = line.slug || agent.slug;
  const model = line.message?.model || agent.model;
  const sessionId = agent.sessionId || line.sessionId || null;

  // Extract cwd and gitBranch from top-level JSONL fields
  const raw = line as unknown as Record<string, unknown>;
  const cwd = (typeof raw.cwd === "string" && raw.cwd) || agent.cwd;
  const matchedWt = resolveWorktreeForCwd(cwd, worktrees);
  const gitBranch =
    (typeof raw.gitBranch === "string" && raw.gitBranch) ||
    agent.gitBranch ||
    (matchedWt &&
    matchedWt.branch !== "(detached)" &&
    matchedWt.branch !== "(unknown)" &&
    matchedWt.branch !== "(bare)"
      ? matchedWt.branch
      : "");
  const worktreeName =
    cwd !== agent.cwd
      ? extractWorktreeName(cwd) || matchedWt?.name || agent.worktreeName
      : agent.worktreeName || matchedWt?.name || "";

  // First user message = task description
  let taskDescription = agent.taskDescription;
  if (!taskDescription && line.type === "user") {
    taskDescription = extractTaskDescription(line) || agent.taskDescription;
  }

  // Extract activity (tool_use or text)
  const event = extractActivity(line);
  let currentActivity = agent.currentActivity;
  let toolCallCount = agent.toolCallCount;
  const recentEvents = [...agent.recentEvents];
  let toolStats = agent.toolStats;
  let lastToolName = agent.lastToolName;

  if (event) {
    currentActivity = event.summary;
    if (event.type === "tool_use") {
      toolCallCount++;
      if (event.toolName) {
        lastToolName = event.toolName;
        toolStats = new Map(toolStats);
        const existing = toolStats.get(event.toolName) ?? { calls: 0, errors: 0 };
        toolStats.set(event.toolName, { ...existing, calls: existing.calls + 1 });
      }
    }
    recentEvents.push(event);
    if (recentEvents.length > MAX_EVENTS) {
      recentEvents.splice(0, recentEvents.length - MAX_EVENTS);
    }
  }

  // Count turns (user messages after the first)
  let turnCount = agent.turnCount;
  if (line.type === "user" && agent.taskDescription) {
    turnCount++;
  }

  // Extract tokens (deduplicated)
  const tokenDelta = extractTokens(line, agent.seenRequestIds);
  let tokens = agent.tokens;
  if (tokenDelta) {
    tokens = {
      input: tokens.input + tokenDelta.input,
      output: tokens.output + tokenDelta.output,
      cacheRead: tokens.cacheRead + tokenDelta.cacheRead,
      cacheCreate: tokens.cacheCreate + tokenDelta.cacheCreate,
    };
  }

  // Capture context size from usage (input_tokens + cache_read)
  let lastContextSize = agent.lastContextSize;
  if (line.type === "assistant" && line.message?.usage) {
    const u = line.message.usage;
    lastContextSize = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  }

  // Check for error in tool_result content blocks
  let hasError = false;
  let errorCount = agent.errorCount;
  if (line.type === "user" && Array.isArray(line.message?.content)) {
    for (const block of line.message.content) {
      if (
        typeof block === "object" &&
        block !== null &&
        "is_error" in block &&
        (block as { is_error?: boolean }).is_error === true
      ) {
        hasError = true;
        break;
      }
    }
  }

  if (hasError) {
    errorCount++;
    // Attribute error to the last tool that was called
    if (lastToolName) {
      toolStats = new Map(toolStats);
      const existing = toolStats.get(lastToolName) ?? { calls: 0, errors: 0 };
      toolStats.set(lastToolName, { ...existing, errors: existing.errors + 1 });
    }
  }

  // Determine status: error on is_error, clear back to running on next assistant message
  let status = agent.status;
  if (hasError) {
    status = "error";
  } else if (line.type === "assistant" && agent.status === "error") {
    status = "running";
  } else if (agent.status === "idle" && event) {
    status = "running";
  }

  return {
    ...agent,
    slug,
    model,
    status,
    lastActivityTime: now,
    tokens,
    currentActivity,
    recentEvents,
    taskDescription,
    turnCount,
    toolCallCount,
    toolStats,
    errorCount,
    lastToolName,
    lastContextSize,
    sessionId,
    cwd,
    gitBranch,
    worktreeName,
    startTime: agent.startTime || now,
  };
}

export function getSortedAgentList(state: AppState): AgentState[] {
  let list = Array.from(state.agents.values());

  if (!state.showCompleted) {
    list = list.filter((a) => a.status !== "done");
  }

  // Apply active worktree filter
  if (state.selectedWorktree) {
    const selected = state.selectedWorktree;
    list = list.filter((a) => agentMatchesWorktree(a, selected, state.worktrees));
  }

  // Apply filter
  if (state.filterText) {
    const query = state.filterText.toLowerCase();
    list = list.filter((a) =>
      a.taskDescription.toLowerCase().includes(query) ||
      a.id.toLowerCase().includes(query) ||
      a.slug.toLowerCase().includes(query) ||
      a.projectName.toLowerCase().includes(query) ||
      a.currentActivity.toLowerCase().includes(query) ||
      a.gitBranch.toLowerCase().includes(query) ||
      a.worktreeName.toLowerCase().includes(query)
    );
  }

  switch (state.sortBy) {
    case "time":
      list.sort((a, b) => a.startTime - b.startTime);
      break;
    case "tokens":
      list.sort(
        (a, b) =>
          b.tokens.input + b.tokens.output - (a.tokens.input + a.tokens.output)
      );
      break;
    case "activity":
      list.sort((a, b) => b.lastActivityTime - a.lastActivityTime);
      break;
    case "cost":
      list.sort((a, b) => calculateCost(b.tokens, b.model) - calculateCost(a.tokens, a.model));
      break;
    case "errors":
      list.sort((a, b) => b.errorCount - a.errorCount);
      break;
    case "branch":
      list.sort((a, b) => a.gitBranch.localeCompare(b.gitBranch));
      break;
  }

  return list;
}

export function getTreeItems(state: AppState): TreeItem[] {
  const flat = getSortedAgentList(state);
  const groups = new Map<string, AgentState[]>();
  const ungrouped: AgentState[] = [];

  for (const agent of flat) {
    if (agent.sessionId) {
      const group = groups.get(agent.sessionId);
      if (group) {
        group.push(agent);
      } else {
        groups.set(agent.sessionId, [agent]);
      }
    } else {
      ungrouped.push(agent);
    }
  }

  const items: TreeItem[] = [];

  for (const [sessionId, agents] of groups) {
    // Sort children by startTime within group
    const sorted = [...agents].sort((a, b) => a.startTime - b.startTime);

    // Separate parent from children
    const parentAgent = sorted.find((a) => a.isParent);
    const children = sorted.filter((a) => !a.isParent);

    // Singleton with only a parent (no subagents) — show flat
    if (sorted.length === 1 && parentAgent) {
      items.push({ kind: "agent", agent: parentAgent, depth: 0, isLast: false });
      continue;
    }

    // Singleton subagent with no group — show flat
    if (sorted.length === 1) {
      items.push({ kind: "agent", agent: sorted[0]!, depth: 0, isLast: false });
      continue;
    }

    const totalTokens = sorted.reduce((s, a) => s + a.tokens.input + a.tokens.output, 0);
    const totalCost = sorted.reduce((s, a) => s + calculateCost(a.tokens, a.model), 0);
    const hasRunning = sorted.some((a) => a.status === "running" || a.status === "idle");
    const slug = parentAgent?.slug || sorted.find((a) => a.slug)?.slug || sessionId.slice(0, 8);
    const collapsed = state.collapsedSessions.has(sessionId);

    items.push({ kind: "group", sessionId, slug, agents: sorted, totalCost, totalTokens, hasRunning, collapsed, parentAgent });

    if (!collapsed) {
      // Show parent first if it exists, then children
      const displayList = parentAgent ? [parentAgent, ...children] : children;
      for (let i = 0; i < displayList.length; i++) {
        items.push({ kind: "agent", agent: displayList[i]!, depth: 1, isLast: i === displayList.length - 1 });
      }
    }
  }

  for (const agent of ungrouped) {
    items.push({ kind: "agent", agent, depth: 0, isLast: false });
  }

  return items;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "k";
  return String(n);
}

export function formatElapsed(startTime: number): string {
  const elapsed = Math.max(0, Date.now() - startTime);
  const secs = Math.floor(elapsed / 1000);
  const mins = Math.floor(secs / 60);
  const hrs = Math.floor(mins / 60);
  if (hrs > 0) return `${hrs}h${mins % 60}m`;
  if (mins > 0) return `${mins}m${secs % 60}s`;
  return `${secs}s`;
}

const SPARK_CHARS = "\u2581\u2582\u2583\u2584\u2585\u2586\u2587\u2588";

export function renderSparkline(snapshots: number[]): string {
  if (snapshots.length < 2) return "";
  // Convert cumulative to deltas
  const deltas: number[] = [];
  for (let i = 1; i < snapshots.length; i++) {
    deltas.push(snapshots[i]! - snapshots[i - 1]!);
  }
  const max = Math.max(...deltas, 1);
  return deltas
    .map((d) => SPARK_CHARS[Math.min(Math.floor((d / max) * 7), 7)])
    .join("");
}

export function peakRate(snapshots: number[]): number {
  if (snapshots.length < 2) return 0;
  let max = 0;
  for (let i = 1; i < snapshots.length; i++) {
    max = Math.max(max, snapshots[i]! - snapshots[i - 1]!);
  }
  return max;
}
