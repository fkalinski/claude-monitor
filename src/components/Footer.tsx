import React from "react";
import { Box, Text } from "ink";
import type { AppState } from "../types.js";

interface FooterProps {
  state: AppState;
}

const SORT_LABELS: Record<AppState["sortBy"], string> = {
  time: "Start",
  tokens: "Tokens",
  activity: "Activity",
  cost: "Cost",
  errors: "Errors",
  branch: "Branch",
};

export function Footer({ state }: FooterProps) {
  const sortLabel = SORT_LABELS[state.sortBy];
  const activeWorktree = state.selectedWorktree
    ? state.worktrees.find((w) => w.path === state.selectedWorktree)?.name ?? state.selectedWorktree
    : null;

  if (state.filterActive) {
    return (
      <Box
        borderStyle="single"
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        paddingX={1}
        justifyContent="space-between"
      >
        <Text>
          <Text bold color="yellow">/ </Text>
          <Text>{state.filterText}</Text>
          <Text color="yellow">_</Text>
          <Text dimColor>  (Esc cancel  Enter accept)</Text>
        </Text>
      </Box>
    );
  }

  return (
    <Box
      borderStyle="single"
      borderTop={false}
      borderLeft={false}
      borderRight={false}
      paddingX={1}
      justifyContent="space-between"
    >
      <Box gap={2}>
        <Text dimColor>
          <Text bold>q</Text> quit
        </Text>
        <Text dimColor>
          <Text bold>h</Text> {state.viewMode === "live" ? "history" : "live"}
        </Text>
        <Text dimColor>
          <Text bold>Enter</Text> details
        </Text>
        <Text dimColor>
          <Text bold>Esc</Text> close
        </Text>
        <Text dimColor>
          <Text bold>s</Text> sort:{sortLabel}
        </Text>
        <Text dimColor>
          <Text bold>c</Text> {state.showCompleted ? "hide" : "show"} done
        </Text>
        <Text dimColor>
          <Text bold>t</Text> {state.treeView ? "flat" : "tree"}
        </Text>
        <Text dimColor>
          <Text bold>w</Text> worktree
        </Text>
        <Text dimColor>
          <Text bold>/</Text> filter
        </Text>
      </Box>
      <Box>
        {activeWorktree ? (
          <Text color="magenta">
            wt:{activeWorktree}{"  "}
          </Text>
        ) : null}
        {state.filterText ? (
          <Text dimColor color="yellow">
            filtered: &quot;{state.filterText}&quot;{"  "}
          </Text>
        ) : null}
        <Text dimColor>
          <Text bold>j/k</Text> navigate
        </Text>
      </Box>
    </Box>
  );
}
