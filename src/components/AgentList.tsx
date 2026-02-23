import { Box, Text } from "ink";
import type { AppState } from "../types.js";
import { getSortedAgentList, getTreeItems } from "../store.js";
import { AgentRow } from "./AgentRow.js";
import { GroupHeaderRow } from "./GroupHeaderRow.js";
import { TextSpinner } from "./TextSpinner.js";

interface AgentListProps {
  state: AppState;
  width: number;
  height: number;
}

export function AgentList({ state, width, height }: AgentListProps) {
  const agents = getSortedAgentList(state);

  if (agents.length === 0) {
    return (
      <Box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1}>
        {state.viewMode === "live" ? (
          <>
            <Text dimColor><TextSpinner /> Waiting for agents...</Text>
            <Text dimColor>Claude Code subagents will appear here</Text>
          </>
        ) : (
          <>
            <Text dimColor>No agents found</Text>
            <Text dimColor>No historical sessions with agents</Text>
          </>
        )}
      </Box>
    );
  }

  if (state.treeView) {
    return <TreeList state={state} width={width} height={height} />;
  }

  // Compact mode uses 1 line per row, normal uses 2
  const compact = width < 60;
  const rowHeight = compact ? 1 : 2;
  const visibleRows = Math.max(1, Math.floor(height / rowHeight));

  // Ensure selected index is in view
  const selectedIdx = Math.min(state.selectedIndex, agents.length - 1);
  let scrollOffset = 0;
  if (selectedIdx >= visibleRows) {
    scrollOffset = selectedIdx - visibleRows + 1;
  }

  const visibleAgents = agents.slice(
    scrollOffset,
    scrollOffset + visibleRows
  );

  return (
    <Box flexDirection="column" flexGrow={1}>
      {visibleAgents.map((agent, i) => (
        <AgentRow
          key={agent.id}
          agent={agent}
          selected={scrollOffset + i === selectedIdx}
          width={width}
        />
      ))}
      {agents.length > visibleRows && (
        <Text dimColor>
          {" "}
          [{scrollOffset + 1}-{Math.min(scrollOffset + visibleRows, agents.length)} of{" "}
          {agents.length}]
        </Text>
      )}
    </Box>
  );
}

function TreeList({ state, width, height }: AgentListProps) {
  const items = getTreeItems(state);
  const compact = width < 60;
  // Group headers always 1 line, agents 1 (compact) or 2 (normal)
  const rowHeight = compact ? 1 : 2;
  const visibleRows = Math.max(1, Math.floor(height / rowHeight));

  const selectedIdx = Math.min(state.selectedIndex, items.length - 1);
  let scrollOffset = 0;
  if (selectedIdx >= visibleRows) {
    scrollOffset = selectedIdx - visibleRows + 1;
  }

  const visibleItems = items.slice(scrollOffset, scrollOffset + visibleRows);

  return (
    <Box flexDirection="column" flexGrow={1}>
      {visibleItems.map((item, i) => {
        const idx = scrollOffset + i;
        const isSelected = idx === selectedIdx;
        if (item.kind === "group") {
          return (
            <GroupHeaderRow
              key={`group-${item.sessionId}`}
              item={item}
              selected={isSelected}
              width={width}
            />
          );
        }
        return (
          <AgentRow
            key={item.agent.id}
            agent={item.agent}
            selected={isSelected}
            width={width}
            treeDepth={item.depth}
            isLastChild={item.isLast}
          />
        );
      })}
      {items.length > visibleRows && (
        <Text dimColor>
          {" "}
          [{scrollOffset + 1}-{Math.min(scrollOffset + visibleRows, items.length)} of{" "}
          {items.length}]
        </Text>
      )}
    </Box>
  );
}
