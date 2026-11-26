import React from "react";
import { Box, Text } from "ink";
import type { AppState, AgentEvent, TreeItem, TeamData, InboxMessage } from "../types.js";
import { getSortedAgentList, getTreeItems, formatTokens, formatElapsed, renderSparkline, peakRate } from "../store.js";
import { calculateCost, formatCost, computeCacheMetrics, getContextWindow, renderBar } from "../pricing.js";
import { matchAgentWorktree } from "./worktreeManager.js";

interface DetailPanelProps {
  state: AppState;
  height: number;
  width?: number;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return (
    String(d.getHours()).padStart(2, "0") +
    ":" +
    String(d.getMinutes()).padStart(2, "0") +
    ":" +
    String(d.getSeconds()).padStart(2, "0")
  );
}

function eventTypeColor(type: AgentEvent["type"]): string {
  switch (type) {
    case "tool_use":
      return "cyan";
    case "text":
      return "white";
    case "error":
      return "red";
    default:
      return "gray";
  }
}

function cacheBarColor(hitRate: number): string {
  if (hitRate > 0.8) return "green";
  if (hitRate > 0.4) return "yellow";
  return "red";
}

function contextGaugeColor(percent: number): string {
  if (percent < 0.6) return "green";
  if (percent < 0.8) return "yellow";
  return "red";
}

function statusChar(status: string): string {
  switch (status) {
    case "running": return "\u25CF";
    case "idle": return "\u25D0";
    case "done": return "\u2713";
    case "error": return "\u2717";
    default: return "?";
  }
}

function statusCharParent(status: string): string {
  switch (status) {
    case "running": return "\u25C6"; // ◆
    case "idle": return "\u25C7"; // ◇
    case "done": return "\u25C6"; // ◆
    case "error": return "\u25C6"; // ◆
    default: return "?";
  }
}

function statusColor(status: string): string {
  switch (status) {
    case "running": return "cyan";
    case "idle": return "yellow";
    case "done": return "green";
    case "error": return "red";
    default: return "gray";
  }
}

function taskStatusIcon(status: string): string {
  switch (status) {
    case "completed": case "done": return "\u2713";
    case "in_progress": case "in-progress": return "\u25CF";
    case "blocked": return "\u2718";
    case "pending": return "\u25CB";
    case "cancelled": case "deferred": return "\u2013";
    default: return "?";
  }
}

function taskStatusColor(status: string): string {
  switch (status) {
    case "completed": case "done": return "green";
    case "in_progress": case "in-progress": return "cyan";
    case "blocked": return "red";
    case "pending": return "gray";
    case "cancelled": case "deferred": return "gray";
    default: return "gray";
  }
}

function TaskSection({ teamData }: { teamData: TeamData }) {
  const tasks = teamData.tasks;
  if (tasks.length === 0) return null;

  const done = tasks.filter((t) => t.status === "done" || t.status === "completed").length;
  const blocked = tasks.filter((t) => t.status === "blocked").length;
  const active = tasks.filter((t) => t.status === "in_progress" || t.status === "in-progress").length;
  const topTasks = tasks.slice(0, 8);

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text bold>Tasks: <Text color="green">{done}/{tasks.length} done</Text>{blocked > 0 ? <Text color="red">, {blocked} blocked</Text> : null}{active > 0 ? <Text color="cyan">, {active} active</Text> : null}</Text>
      {topTasks.map((t) => (
        <Text key={t.id} wrap="truncate">
          <Text color={taskStatusColor(t.status)}>{taskStatusIcon(t.status)} </Text>
          <Text dimColor>#{t.id} </Text>
          <Text>{t.subject.length > 40 ? t.subject.slice(0, 37) + "..." : t.subject}</Text>
          {t.owner ? <Text dimColor> @{t.owner}</Text> : null}
        </Text>
      ))}
      {tasks.length > 8 ? <Text dimColor>  ...and {tasks.length - 8} more</Text> : null}
    </Box>
  );
}

function InboxSection({ messages, agentName }: { messages: InboxMessage[]; agentName: string }) {
  if (messages.length === 0) return null;
  const unread = messages.filter((m) => !m.read).length;
  const recent = messages.slice(-5);

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text bold>Inbox{unread > 0 ? <Text color="yellow"> ({unread} unread)</Text> : null}</Text>
      {recent.map((m, i) => (
        <Text key={i} wrap="truncate">
          <Text dimColor>{m.timestamp ? m.timestamp.slice(11, 19) : "??:??:??"} </Text>
          <Text color="blue">{m.from}: </Text>
          <Text>{m.summary || (m.text.length > 50 ? m.text.slice(0, 47) + "..." : m.text)}</Text>
          {!m.read ? <Text color="yellow"> \u2709</Text> : null}
        </Text>
      ))}
    </Box>
  );
}

function GroupDetail({ item, teamData }: { item: Extract<TreeItem, { kind: "group" }>; teamData?: TeamData }) {
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor="gray"
      paddingX={1}
      width="50%"
    >
      <Box flexDirection="column" marginBottom={1}>
        <Text bold color="magenta">Session: {item.slug}</Text>
        <Text dimColor>ID: {item.sessionId}</Text>
        {teamData ? <Text dimColor>Team: <Text color="cyan">{teamData.teamName}</Text></Text> : null}
      </Box>
      <Box marginBottom={1} gap={2}>
        <Text>
          <Text bold>{item.agents.length}</Text>
          <Text dimColor> agents</Text>
        </Text>
        <Text>
          <Text color="yellow" bold>{formatTokens(item.totalTokens)}</Text>
          <Text dimColor> tokens</Text>
        </Text>
        <Text>
          <Text color="yellow" bold>{formatCost(item.totalCost)}</Text>
        </Text>
      </Box>
      {teamData ? <TaskSection teamData={teamData} /> : null}
      <Text bold>Agents:</Text>
      <Box flexDirection="column">
        {item.agents.map((a) => {
          const cost = formatCost(calculateCost(a.tokens, a.model));
          const task = a.taskDescription
            ? a.taskDescription.length > 40
              ? a.taskDescription.slice(0, 37) + "..."
              : a.taskDescription
            : "...";
          return (
            <Text key={a.id} wrap="truncate">
              <Text color={statusColor(a.status)}>{a.isParent ? statusCharParent(a.status) : statusChar(a.status)} </Text>
              <Text bold>{a.id.slice(0, 7)}</Text>
              {a.agentName ? <Text color="magenta"> {a.agentName}</Text> : null}
              <Text> </Text>
              <Text dimColor>{task}</Text>
              <Text> </Text>
              <Text color="yellow">{cost}</Text>
              {a.unreadMessages > 0 ? <Text color="yellow"> {"\u2709"}{a.unreadMessages}</Text> : null}
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}

export function DetailPanel({ state, height, width }: DetailPanelProps) {
  if (state.treeView) {
    const items = getTreeItems(state);
    const idx = Math.min(state.selectedIndex, items.length - 1);
    const item = items[idx];
    if (!item) {
      return (
        <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} width="50%">
          <Text dimColor>No item selected</Text>
        </Box>
      );
    }
    if (item.kind === "group") {
      const td = state.teamData.get(item.sessionId);
      return <GroupDetail item={item} teamData={td} />;
    }
    // For agent items in tree view, fall through to normal agent detail
  }

  const agents = state.treeView
    ? getTreeItems(state)
        .filter((t): t is Extract<TreeItem, { kind: "agent" }> => t.kind === "agent")
        .map((t) => t.agent)
    : getSortedAgentList(state);

  const idx = state.treeView
    ? (() => {
        const items = getTreeItems(state);
        const selectedItem = items[Math.min(state.selectedIndex, items.length - 1)];
        if (selectedItem?.kind === "agent") {
          return agents.findIndex((a) => a.id === selectedItem.agent.id);
        }
        return 0;
      })()
    : Math.min(state.selectedIndex, agents.length - 1);

  const agent = agents[idx];

  if (!agent) {
    return (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor="gray"
        paddingX={1}
        width="50%"
      >
        <Text dimColor>No agent selected</Text>
      </Box>
    );
  }

  const cost = calculateCost(agent.tokens, agent.model);

  // Task description - first 5 lines
  const taskLines = agent.taskDescription
    ? agent.taskDescription.split("\n").slice(0, 5)
    : ["(no description)"];

  // Tool stats - sorted by call count, top 8
  const toolEntries = Array.from(agent.toolStats.entries())
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 8);

  // Cache metrics
  const cache = computeCacheMetrics(agent.tokens, agent.model);

  // Context gauge
  const ctxWindow = getContextWindow(agent.model);
  const ctxPercent = ctxWindow > 0 ? agent.lastContextSize / ctxWindow : 0;

  // Sparkline
  const sparkline = renderSparkline(agent.tokenSnapshots);
  const peak = peakRate(agent.tokenSnapshots);
  const matchedWorktree = matchAgentWorktree(agent, state.worktrees);

  // Timeline - show most recent events that fit
  const headerLines = 18; // rough estimate of header area
  const timelineHeight = Math.max(3, height - headerLines);
  const events = agent.recentEvents.slice(-timelineHeight);

  // Calculate available width for event summaries
  const panelInnerWidth = (width ?? 80) - 4;
  const timestampPrefixLen = 11;

  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor="gray"
      paddingX={1}
      width="50%"
    >
      {/* Agent Info */}
      <Box flexDirection="column" marginBottom={1}>
        <Text bold color="cyan">
          Agent {agent.id}
        </Text>
        <Box gap={2}>
          {agent.slug ? <Text dimColor>slug: {agent.slug}</Text> : null}
          {agent.model ? <Text dimColor>model: {agent.model}</Text> : null}
        </Box>
        {agent.agentName ? (
          <Box gap={2}>
            <Text dimColor>Name: <Text color="magenta">{agent.agentName}</Text></Text>
            {agent.subagentType ? <Text dimColor>Type: <Text>{agent.subagentType}</Text></Text> : null}
            {agent.teamName ? <Text dimColor>Team: <Text>{agent.teamName}</Text></Text> : null}
          </Box>
        ) : null}
        <Text dimColor>
          Status: <Text color={agent.status === "done" ? "green" : "cyan"}>{agent.status}</Text>
          {agent.isParent ? <Text color="magenta"> [parent]</Text> : null}
          {" | "}Elapsed: {formatElapsed(agent.startTime)}
        </Text>
        <Text>
          <Text dimColor>Cost: </Text>
          <Text color="yellow" bold>{formatCost(cost)}</Text>
          {agent.model ? <Text dimColor> ({agent.model})</Text> : null}
        </Text>
      </Box>

      {/* Git Info */}
      {agent.gitBranch || agent.worktreeName || matchedWorktree ? (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold>Git:</Text>
          {agent.gitBranch || matchedWorktree?.branch ? (
            <Text dimColor>Branch:   <Text color="cyan">{agent.gitBranch || matchedWorktree?.branch}</Text></Text>
          ) : null}
          {agent.worktreeName || matchedWorktree?.name ? (
            <Text dimColor>
              Worktree: <Text color="magenta">{agent.worktreeName || matchedWorktree?.name}</Text>
              {matchedWorktree?.head ? <Text dimColor> ({matchedWorktree.head.slice(0, 7)})</Text> : null}
            </Text>
          ) : null}
          {matchedWorktree?.path ? <Text dimColor wrap="truncate">WT Path:  {matchedWorktree.path}</Text> : null}
          {agent.cwd ? <Text dimColor wrap="truncate">CWD:      {agent.cwd}</Text> : null}
        </Box>
      ) : null}

      {/* Task Description */}
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Task:</Text>
        {taskLines.map((line, i) => (
          <Text key={i} wrap="truncate">
            {line}
          </Text>
        ))}
      </Box>

      {/* Token Breakdown */}
      <Box marginBottom={1} gap={2}>
        <Text>
          <Text dimColor>in:</Text>
          <Text color="yellow">{formatTokens(agent.tokens.input)}</Text>
        </Text>
        <Text>
          <Text dimColor>out:</Text>
          <Text color="yellow">{formatTokens(agent.tokens.output)}</Text>
        </Text>
        <Text>
          <Text dimColor>cache_r:</Text>
          <Text>{formatTokens(agent.tokens.cacheRead)}</Text>
        </Text>
        <Text>
          <Text dimColor>cache_w:</Text>
          <Text>{formatTokens(agent.tokens.cacheCreate)}</Text>
        </Text>
      </Box>

      {/* Cache Efficiency */}
      {agent.tokens.cacheRead > 0 || agent.tokens.cacheCreate > 0 ? (
        <Box marginBottom={1}>
          <Text>
            <Text dimColor>Cache: </Text>
            <Text color={cacheBarColor(cache.hitRate)}>{Math.round(cache.hitRate * 100)}% hit</Text>
            <Text dimColor>  saving </Text>
            <Text color={cacheBarColor(cache.hitRate)}>{Math.round(cache.savingsPercent * 100)}%</Text>
            <Text dimColor>  [</Text>
            <Text color={cacheBarColor(cache.hitRate)}>{renderBar(cache.hitRate, 10)}</Text>
            <Text dimColor>]</Text>
          </Text>
        </Box>
      ) : null}

      {/* Context Window Gauge */}
      {agent.lastContextSize > 0 ? (
        <Box marginBottom={1}>
          <Text>
            <Text dimColor>Context: [</Text>
            <Text color={contextGaugeColor(ctxPercent)}>{renderBar(ctxPercent, 20)}</Text>
            <Text dimColor>] </Text>
            <Text color={contextGaugeColor(ctxPercent)}>{Math.round(ctxPercent * 100)}%</Text>
            <Text dimColor> ({formatTokens(agent.lastContextSize)} / {formatTokens(ctxWindow)})</Text>
          </Text>
        </Box>
      ) : null}

      {/* Sparkline + Rate */}
      {sparkline ? (
        <Box marginBottom={1}>
          <Text>
            <Text dimColor>Rate: </Text>
            <Text>{sparkline}</Text>
            <Text dimColor>  peak:{formatTokens(peak)}/20s</Text>
          </Text>
        </Box>
      ) : null}

      {/* Stats */}
      <Box marginBottom={1} gap={2}>
        <Text dimColor>
          Turns: <Text>{agent.turnCount}</Text>
        </Text>
        <Text dimColor>
          Tools: <Text>{agent.toolCallCount}</Text>
        </Text>
        {agent.errorCount > 0 ? (
          <Text color="red">
            Errors: <Text bold>{agent.errorCount}</Text>
          </Text>
        ) : null}
      </Box>

      {/* Tool Breakdown */}
      {toolEntries.length > 0 ? (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold>Tools:</Text>
          <Box flexWrap="wrap" gap={1}>
            {toolEntries.map(([name, stats]) => (
              <Text key={name}>
                <Text dimColor>{name}</Text>
                <Text> {stats.calls}</Text>
                {stats.errors > 0 ? (
                  <Text color="red"> ({stats.errors}err)</Text>
                ) : null}
              </Text>
            ))}
          </Box>
        </Box>
      ) : null}

      {/* Team Tasks */}
      {(() => {
        const td = agent.sessionId ? state.teamData.get(agent.sessionId) : undefined;
        if (td) return <TaskSection teamData={td} />;
        return null;
      })()}

      {/* Inbox Messages */}
      {(() => {
        const td = agent.sessionId ? state.teamData.get(agent.sessionId) : undefined;
        const messages = td && agent.agentName ? td.inbox.get(agent.agentName) : undefined;
        if (messages && messages.length > 0) return <InboxSection messages={messages} agentName={agent.agentName} />;
        return null;
      })()}

      {/* Timeline */}
      <Text bold>Recent Activity:</Text>
      <Box flexDirection="column" flexGrow={1}>
        {events.map((event, i) => {
          const typeLabel = event.type === "tool_use"
            ? event.toolName ?? "tool"
            : event.type;
          const summaryWidth = Math.max(10, panelInnerWidth - timestampPrefixLen - typeLabel.length - 1);
          const summary = event.summary.length > summaryWidth
            ? event.summary.slice(0, summaryWidth - 3) + "..."
            : event.summary;
          return (
            <Text key={i} wrap="truncate">
              <Text dimColor>[{formatTime(event.timestamp)}]</Text>{" "}
              <Text color={eventTypeColor(event.type)}>
                {typeLabel}
              </Text>{" "}
              <Text>{summary}</Text>
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}
