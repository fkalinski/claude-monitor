import { Box, Text } from "ink";
import type { AgentState, WorktreeInfo } from "../types.js";
import { calculateCost, formatCost } from "../pricing.js";
import { summarizeWorktrees } from "./worktreeManager.js";

export interface WorktreeSelectorProps {
  worktrees: WorktreeInfo[];
  agents: Iterable<AgentState>;
  selectedWorktreePath: string | null;
  selectedIndex: number;
}

/**
 * Interactive worktree filter selector overlay for Ring-2 TUI (`FB-CLAUDE-003`).
 * Harvested from `@modular-react/orchestrator` `WorktreeSelector`.
 */
export function WorktreeSelector({
  worktrees,
  agents,
  selectedWorktreePath,
  selectedIndex,
}: WorktreeSelectorProps) {
  const agentList = Array.from(agents);
  const activeTotal = agentList.filter((a) => a.status === "running" || a.status === "idle").length;
  const totalCostUsd = agentList.reduce((sum, a) => sum + calculateCost(a.tokens, a.model), 0);
  const summaries = summarizeWorktrees(worktrees, agentList);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" padding={1} flexGrow={1}>
      <Box marginBottom={1} justifyContent="space-between">
        <Text bold color="yellow">
          Select Worktree Filter ({worktrees.length} discovered)
        </Text>
        <Text dimColor>
          {selectedWorktreePath ? "filtered" : "showing all"}
        </Text>
      </Box>

      <Box>
        <Text color={selectedIndex === 0 ? "cyan" : undefined} bold={selectedIndex === 0}>
          {selectedIndex === 0 ? "❯ " : "  "}
          All Worktrees
        </Text>
        <Text dimColor>
          {" "}
          ({agentList.length} agents, {activeTotal} active, {formatCost(totalCostUsd)})
        </Text>
        {selectedWorktreePath === null ? <Text color="green"> [active]</Text> : null}
      </Box>

      {summaries.map((summary, idx) => {
        const rowIdx = idx + 1;
        const isCursor = rowIdx === selectedIndex;
        const wt = summary.worktree;
        const isSelectedFilter = selectedWorktreePath === wt.path;
        const shortHead = wt.head ? ` ${wt.head.slice(0, 7)}` : "";

        return (
          <Box key={wt.path}>
            <Text color={isCursor ? "cyan" : undefined} bold={isCursor}>
              {isCursor ? "❯ " : "  "}
              {wt.name}
            </Text>
            <Text color="magenta"> ({wt.branch})</Text>
            {shortHead ? <Text dimColor>{shortHead}</Text> : null}
            {wt.isCurrent ? <Text color="yellow"> * current</Text> : null}
            <Text dimColor>
              {" "}
              — {summary.totalAgents}ag/{summary.activeAgents}act {formatCost(summary.totalCostUsd)}
            </Text>
            {isSelectedFilter ? <Text color="green"> [active]</Text> : null}
          </Box>
        );
      })}

      {worktrees.length === 0 ? (
        <Box marginTop={1}>
          <Text dimColor>No git worktrees discovered for the current directory.</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>↑↓/j/k: Navigate | Enter: Select | Esc: Cancel</Text>
      </Box>
    </Box>
  );
}
