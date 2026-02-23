import React, { useReducer, useEffect, useRef } from "react";
import { Box, Text, useInput } from "ink";
import { FullScreenBox, useScreenSize } from "fullscreen-ink";
import { appReducer, initialState, getTreeItems } from "../store.js";
import { watchForAgents } from "../scanner.js";
import { FileWatcher } from "../watcher.js";
import { parseJsonlLine } from "../parser.js";
import { loadTeamData } from "../team-reader.js";
import { Header } from "./Header.js";
import { Footer } from "./Footer.js";
import { AgentList } from "./AgentList.js";
import { DetailPanel } from "./DetailPanel.js";
import { HistoryBrowser } from "./HistoryBrowser.js";
import type { AppAction } from "../types.js";

interface AppProps {
  projectFilter?: string;
  startInHistory?: boolean;
  showAll?: boolean;
  onExit: () => void;
}

export function App({ projectFilter, startInHistory, showAll, onExit }: AppProps) {
  const [state, dispatch] = useReducer(appReducer, undefined, () => {
    const s = initialState();
    if (startInHistory) s.viewMode = "history";
    if (showAll) s.showCompleted = true;
    return s;
  });

  const { width, height } = useScreenSize();
  const fileWatcherRef = useRef<FileWatcher | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  // Set up file watcher and scanner
  useEffect(() => {
    const fileWatcher = new FileWatcher((agentId, rawLine) => {
      const line = parseJsonlLine(rawLine);
      if (line) {
        dispatch({ type: "AGENT_LINE", agentId, line });
      }
    });
    fileWatcherRef.current = fileWatcher;

    const stopScanner = watchForAgents((event, agent) => {
      if (event === "added") {
        dispatch({ type: "AGENT_DISCOVERED", agent });
        fileWatcher.watch(agent.agentId, agent.jsonlPath);
      } else {
        dispatch({ type: "AGENT_REMOVED", agentId: agent.agentId });
        fileWatcher.unwatch(agent.agentId);
      }
    }, projectFilter);

    cleanupRef.current = () => {
      stopScanner();
      fileWatcher.destroy();
    };

    return () => {
      stopScanner();
      fileWatcher.destroy();
    };
  }, [projectFilter]);

  // Tick timer for elapsed time and idle detection
  useEffect(() => {
    const interval = setInterval(() => {
      dispatch({ type: "TICK" });
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  // Team data polling — check for tasks/inbox every 5s
  useEffect(() => {
    function pollTeamData() {
      const seenTeams = new Set<string>();
      for (const agent of state.agents.values()) {
        const teamName = agent.teamName;
        if (!teamName || seenTeams.has(teamName)) continue;
        seenTeams.add(teamName);
        const data = loadTeamData(teamName);
        if (data && agent.sessionId) {
          dispatch({ type: "TEAM_DATA_LOADED", sessionId: agent.sessionId, data });
        }
      }
    }
    pollTeamData();
    const interval = setInterval(pollTeamData, 5000);
    return () => clearInterval(interval);
  }, [state.agents.size]);

  // Keyboard input - only active when stdin supports raw mode
  const isInputActive = process.stdin.isTTY ?? false;
  useInput((input, key) => {
    // Filter mode intercepts all keystrokes
    if (state.filterActive) {
      if (key.escape || key.return) {
        dispatch({ type: "CLEAR_FILTER" });
        // Keep filterText on Enter, clear on Esc
        if (key.escape) {
          dispatch({ type: "UPDATE_FILTER", text: "" });
          dispatch({ type: "CLEAR_FILTER" });
        }
        return;
      }
      if (key.backspace || key.delete) {
        dispatch({ type: "UPDATE_FILTER", text: state.filterText.slice(0, -1) });
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        dispatch({ type: "UPDATE_FILTER", text: state.filterText + input });
        return;
      }
      return;
    }

    if (input === "q") {
      onExit();
      return;
    }

    if (input === "h") {
      dispatch({ type: "TOGGLE_VIEW" });
      return;
    }

    if (input === "s") {
      dispatch({ type: "CYCLE_SORT" });
      return;
    }

    if (input === "c") {
      dispatch({ type: "TOGGLE_COMPLETED" });
      return;
    }

    if (input === "t") {
      dispatch({ type: "TOGGLE_TREE" });
      return;
    }

    if (input === "/") {
      dispatch({ type: "START_FILTER" });
      return;
    }

    // Vim-style navigation
    if (input === "j" || key.downArrow) {
      dispatch({ type: "SELECT_NEXT" });
    } else if (input === "k" || key.upArrow) {
      dispatch({ type: "SELECT_PREV" });
    } else if (key.return) {
      if (state.treeView) {
        const items = getTreeItems(state);
        const item = items[Math.min(state.selectedIndex, items.length - 1)];
        if (item?.kind === "group") {
          dispatch({ type: "TOGGLE_COLLAPSE", sessionId: item.sessionId });
          return;
        }
      }
      dispatch({ type: "TOGGLE_DETAIL" });
    } else if (key.escape) {
      if (state.filterText) {
        dispatch({ type: "UPDATE_FILTER", text: "" });
        dispatch({ type: "CLEAR_FILTER" });
      } else if (state.detailOpen) {
        dispatch({ type: "CLOSE_DETAIL" });
      } else if (state.viewMode === "history" && state.agents.size > 0) {
        // Go back to history browser (clear loaded agents)
        dispatch({ type: "SET_HISTORY_AGENTS", agents: new Map() });
      } else if (state.viewMode === "history") {
        dispatch({ type: "TOGGLE_VIEW" });
      }
    }
  }, { isActive: isInputActive });

  const contentHeight = Math.max(1, height - 4); // Header + footer

  return (
    <FullScreenBox flexDirection="column">
      <Header state={state} />
      <Box flexGrow={1}>
        {state.viewMode === "history" && state.agents.size === 0 ? (
          <HistoryBrowser dispatch={dispatch} height={contentHeight} />
        ) : (
          <>
            <Box width={state.detailOpen ? "50%" : "100%"} flexDirection="column">
              <AgentList
                state={state}
                width={state.detailOpen ? Math.floor(width / 2) : width}
                height={contentHeight}
              />
            </Box>
            {state.detailOpen && (
              <DetailPanel state={state} height={contentHeight} width={Math.floor(width / 2)} />
            )}
          </>
        )}
      </Box>
      <Footer state={state} />
    </FullScreenBox>
  );
}
