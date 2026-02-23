import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { listHistorySessions, loadSessionAgents } from "../history.js";
import type { HistorySession } from "../history.js";
import type { AppAction } from "../types.js";

interface HistoryBrowserProps {
  dispatch: React.Dispatch<AppAction>;
  height: number;
}

function formatDate(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function HistoryBrowser({ dispatch, height }: HistoryBrowserProps) {
  const [sessions] = useState<HistorySession[]>(() => listHistorySessions());
  const [selectedIdx, setSelectedIdx] = useState(0);
  useInput((input, key) => {
    if (key.downArrow) {
      setSelectedIdx((i) => Math.min(i + 1, sessions.length - 1));
    } else if (key.upArrow) {
      setSelectedIdx((i) => Math.max(i - 1, 0));
    } else if (key.return && sessions.length > 0) {
      const session = sessions[selectedIdx];
      if (session) {
        const agents = loadSessionAgents(session.projectPath);
        dispatch({ type: "SET_HISTORY_AGENTS", agents });
      }
    }
  });

  if (sessions.length === 0) {
    return (
      <Box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1}>
        <Text dimColor>No historical sessions found</Text>
      </Box>
    );
  }

  const visibleCount = Math.max(1, height - 4);
  let scrollOffset = 0;
  if (selectedIdx >= visibleCount) {
    scrollOffset = selectedIdx - visibleCount + 1;
  }
  const visible = sessions.slice(scrollOffset, scrollOffset + visibleCount);

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1}>
      <Text bold>Select a session to browse (Enter to load):</Text>
      <Text> </Text>
      {visible.map((session, i) => {
        const isSelected = scrollOffset + i === selectedIdx;
        return (
          <Box key={session.sessionId}>
            <Text inverse={isSelected}>
              <Text color={isSelected ? "white" : "cyan"}>
                {" "}
                {isSelected ? ">" : " "}{" "}
              </Text>
              <Text bold={isSelected}>{session.projectName}</Text>
              <Text dimColor={!isSelected}>
                {"  "}
                {formatDate(session.timestamp)}
                {"  "}
                {session.agentCount} agent{session.agentCount !== 1 ? "s" : ""}
              </Text>
              <Text dimColor> {session.sessionId.slice(0, 8)}</Text>
            </Text>
          </Box>
        );
      })}
      {sessions.length > visibleCount && (
        <Text dimColor>
          {" "}
          [{scrollOffset + 1}-{Math.min(scrollOffset + visibleCount, sessions.length)} of{" "}
          {sessions.length}]
        </Text>
      )}
    </Box>
  );
}
