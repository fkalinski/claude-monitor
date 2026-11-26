import { Box, Text } from "ink";
import type { AgentState } from "../types.js";
import { formatElapsed, renderSparkline } from "../store.js";
import { calculateCost, formatCost, getContextWindow, renderBar } from "../pricing.js";
import { TextSpinner } from "./TextSpinner.js";

interface AgentRowProps {
  agent: AgentState;
  selected: boolean;
  width: number;
  treeDepth?: number;
  isLastChild?: boolean;
}

function statusIcon(status: AgentState["status"], isParent: boolean): {
  icon: string;
  color: string;
} {
  if (isParent) {
    switch (status) {
      case "running":
        return { icon: "\u25C6", color: "cyan" }; // ◆
      case "idle":
        return { icon: "\u25C7", color: "yellow" }; // ◇
      case "done":
        return { icon: "\u25C6", color: "green" }; // ◆
      case "error":
        return { icon: "\u25C6", color: "red" }; // ◆
    }
  }
  switch (status) {
    case "running":
      return { icon: "\u25CF", color: "cyan" };
    case "idle":
      return { icon: "\u25D0", color: "yellow" };
    case "done":
      return { icon: "\u2713", color: "green" };
    case "error":
      return { icon: "\u2717", color: "red" };
  }
}

function StatusIndicator({ status, isParent }: { status: AgentState["status"]; isParent?: boolean }) {
  if (status === "running" && !isParent) {
    return <Box paddingX={1}><Text color="cyan"><TextSpinner /></Text></Box>;
  }
  const { icon, color } = statusIcon(status, isParent ?? false);
  return <Box paddingX={1}><Text color={color}>{icon}</Text></Box>;
}

function contextGaugeColor(percent: number): string {
  if (percent < 0.6) return "green";
  if (percent < 0.8) return "yellow";
  return "red";
}

export function AgentRow({ agent, selected, width, treeDepth = 0, isLastChild = false }: AgentRowProps) {
  const treePrefix1 = treeDepth > 0 ? (isLastChild ? " └─ " : " ├─ ") : "";
  const treePrefix2 = treeDepth > 0 ? (isLastChild ? "    " : " │  ") : "";
  const effectiveWidth = treeDepth > 0 ? width - 4 : width;
  const elapsed = formatElapsed(agent.startTime);
  const cost = formatCost(calculateCost(agent.tokens, agent.model));
  const sparkline = renderSparkline(agent.tokenSnapshots);
  const isRunning = agent.status === "running" || agent.status === "idle";

  // Context gauge
  const ctxWindow = getContextWindow(agent.model);
  const ctxPercent = ctxWindow > 0 ? agent.lastContextSize / ctxWindow : 0;
  const ctxGauge = isRunning && agent.lastContextSize > 0
    ? `ctx:[${renderBar(ctxPercent, 6)}] ${Math.round(ctxPercent * 100)}%`
    : "";

  // Error badge
  const errorBadge = agent.errorCount > 0 ? ` ${agent.errorCount}err` : "";

  // Truncate task description to fit
  const metaWidth = 35 + cost.length + errorBadge.length + (sparkline ? sparkline.length + 1 : 0);
  const idWidth = 9;
  const availableForTask = Math.max(10, effectiveWidth - metaWidth - idWidth - 4);
  const task = agent.taskDescription
    ? agent.taskDescription.length > availableForTask
      ? agent.taskDescription.slice(0, availableForTask - 3) + "..."
      : agent.taskDescription
    : "...";

  const compact = effectiveWidth < 60;

  if (compact) {
    const fixedWidth = 3 + 6 + 1 + elapsed.length + 1 + cost.length + 1;
    const activityAvailable = Math.max(5, effectiveWidth - fixedWidth);
    const activity =
      agent.currentActivity.length > activityAvailable
        ? agent.currentActivity.slice(0, activityAvailable - 3) + "..."
        : agent.currentActivity;

    return (
      <Box>
        {treePrefix1 ? <Text dimColor>{treePrefix1}</Text> : null}
        <StatusIndicator status={agent.status} isParent={agent.isParent} />
        <Text inverse={selected} backgroundColor={selected ? "gray" : undefined}>
          <Text bold color={selected ? "white" : agent.isParent ? "magenta" : undefined}>
            {agent.isParent ? "lead" : agent.id.slice(0, 5)}
          </Text>
          {agent.agentName ? <Text color="magenta"> {agent.agentName}</Text> : null}
          <Text> </Text>
          <Text dimColor={!selected}>{activity}</Text>
          <Text> </Text>
          <Text dimColor>{elapsed}</Text>
          <Text> </Text>
          <Text color="yellow">{cost}</Text>
          {agent.unreadMessages > 0 ? <Text color="yellow"> \u2709</Text> : null}
        </Text>
      </Box>
    );
  }

  const activityAvailable = Math.max(10, effectiveWidth - 14 - (ctxGauge ? ctxGauge.length + 2 : 0));
  const activity =
    agent.currentActivity.length > activityAvailable
      ? agent.currentActivity.slice(0, activityAvailable - 3) + "..."
      : agent.currentActivity;

  const line2Prefix = treeDepth > 0
    ? treePrefix2 + "        \u2514\u2500 "
    : "           \u2514\u2500 ";

  // Agent name + type badge
  const nameBadge = agent.agentName ? ` ${agent.agentName}` : "";
  const typeBadge = agent.subagentType && agent.subagentType !== "general-purpose"
    ? ` [${agent.subagentType}]`
    : "";

  return (
    <Box flexDirection="column">
      <Box>
        {treePrefix1 ? <Text dimColor>{treePrefix1}</Text> : null}
        <StatusIndicator status={agent.status} isParent={agent.isParent} />
        <Text
          inverse={selected}
          backgroundColor={selected ? "gray" : undefined}
        >
          <Text bold color={selected ? "white" : agent.isParent ? "magenta" : undefined}>
            {agent.isParent ? "parent" : agent.id.slice(0, 7)}
          </Text>
          {nameBadge ? <Text color="magenta">{nameBadge}</Text> : null}
          {typeBadge ? <Text dimColor>{typeBadge}</Text> : null}
          <Text> </Text>
          <Text dimColor={!selected}>{task}</Text>
          <Text> </Text>
          <Text dimColor>
            {elapsed}
          </Text>
          {sparkline ? <Text dimColor> {sparkline}</Text> : null}
          <Text> </Text>
          <Text color="yellow">{cost}</Text>
          {agent.errorCount > 0 ? (
            <Text color="red">{errorBadge}</Text>
          ) : null}
          {agent.unreadMessages > 0 ? (
            <Text color="yellow"> {"\u2709"}</Text>
          ) : null}
          {agent.projectName ? (
            <Text dimColor color="blue">
              {" "}
              [{agent.projectName}]
            </Text>
          ) : null}
          {agent.gitBranch || agent.worktreeName ? (
            <Text dimColor color={agent.worktreeName ? "magenta" : "blue"}>
              {" "}
              [
              {agent.worktreeName
                ? `wt:${agent.gitBranch || agent.worktreeName}`
                : agent.gitBranch}
              ]
            </Text>
          ) : null}
        </Text>
      </Box>
      <Box>
        <Text dimColor>
          {line2Prefix}
          <Text color={agent.status === "running" ? "cyan" : undefined}>
            {activity}
          </Text>
        </Text>
        {ctxGauge ? (
          <Text> <Text color={contextGaugeColor(ctxPercent)}>{ctxGauge}</Text></Text>
        ) : null}
      </Box>
    </Box>
  );
}
