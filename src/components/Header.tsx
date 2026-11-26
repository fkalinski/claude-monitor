import { Box, Text } from "ink";
import type { AppState } from "../types.js";
import { formatTokens } from "../store.js";
import { calculateCost, formatCost } from "../pricing.js";
import { TextSpinner } from "./TextSpinner.js";

interface HeaderProps {
  state: AppState;
}

export function Header({ state }: HeaderProps) {
  const agents = Array.from(state.agents.values());
  const running = agents.filter(
    (a) => a.status === "running" || a.status === "idle"
  ).length;
  const done = agents.filter((a) => a.status === "done").length;
  const totalTokens = agents.reduce(
    (sum, a) => sum + a.tokens.input + a.tokens.output,
    0
  );
  const totalCost = agents.reduce(
    (sum, a) => sum + calculateCost(a.tokens, a.model),
    0
  );

  // Count unique sessions for tree view
  const sessionCount = state.treeView
    ? new Set(agents.map((a) => a.sessionId).filter(Boolean)).size
    : 0;

  // Count agents in worktrees and active worktree selection
  const worktreeCount = agents.filter((a) => a.worktreeName).length;
  const selectedWt = state.selectedWorktree
    ? state.worktrees.find((w) => w.path === state.selectedWorktree)
    : undefined;
  const activeWorktreeLabel = selectedWt
    ? `${selectedWt.name} (${selectedWt.branch})`
    : state.selectedWorktree ?? null;

  const viewLabel =
    state.viewMode === "live" ? " LIVE " : " HISTORY ";
  const viewColor = state.viewMode === "live" ? "green" : "yellow";

  return (
    <Box
      borderStyle="single"
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      paddingX={1}
      justifyContent="space-between"
    >
      <Box gap={2}>
        <Text bold color="cyan">
          claude-monitor
        </Text>
        <Text backgroundColor={viewColor} color="black" bold>
          {viewLabel}
        </Text>
        {activeWorktreeLabel ? (
          <Text color="magenta" bold>
            wt:{activeWorktreeLabel}
          </Text>
        ) : null}
        {state.viewMode === "live" && running > 0 ? <Text><TextSpinner color="green" /> </Text> : null}
      </Box>
      <Box gap={2}>
        {worktreeCount > 0 || state.worktrees.length > 0 ? (
          <Text>
            <Text bold color="magenta">
              {worktreeCount > 0 ? worktreeCount : state.worktrees.length}
            </Text>
            <Text dimColor> wt</Text>
          </Text>
        ) : null}
        {sessionCount > 0 ? (
          <Text>
            <Text bold>{sessionCount}</Text>
            <Text dimColor> sessions</Text>
          </Text>
        ) : null}
        <Text>
          <Text bold>{agents.length}</Text>
          <Text dimColor> agents</Text>
        </Text>
        <Text>
          <Text color="green" bold>
            {running}
          </Text>
          <Text dimColor> active</Text>
        </Text>
        <Text>
          <Text dimColor>
            {done} done
          </Text>
        </Text>
        <Text>
          <Text color="yellow" bold>
            {formatTokens(totalTokens)}
          </Text>
          <Text dimColor> tokens</Text>
        </Text>
        <Text>
          <Text color="yellow" bold>
            {formatCost(totalCost)}
          </Text>
        </Text>
      </Box>
    </Box>
  );
}
