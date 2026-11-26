import React, { useReducer, useEffect, useRef, useState } from "react";
import { Box, useInput, useStdin } from "ink";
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
import { WorktreeSelector } from "./WorktreeSelector.js";
import { useWorktrees } from "./useWorktrees.js";
import type { AppState, WorktreeInfo } from "../types.js";

export interface AppProps {
  projectFilter?: string;
  startInHistory?: boolean;
  showAll?: boolean;
  onExit: () => void;
  initialStateOverride?: AppState;
  initialWorktrees?: WorktreeInfo[];
  disableWatchers?: boolean;
  disableInput?: boolean;
  screenSize?: { width: number; height: number };
}

export function App({
  projectFilter,
  startInHistory,
  showAll,
  onExit,
  initialStateOverride,
  initialWorktrees,
  disableWatchers = false,
  disableInput = false,
  screenSize,
}: AppProps) {
  const [state, dispatch] = useReducer(appReducer, undefined, () => {
    if (initialStateOverride) return initialStateOverride;
    const s = initialState();
    if (startInHistory) s.viewMode = "history";
    if (showAll) s.showCompleted = true;
    return s;
  });

  const [showWorktreeSelector, setShowWorktreeSelector] = useState(false);
  const [worktreeSelectorIndex, setWorktreeSelectorIndex] = useState(0);

  const { worktrees } = useWorktrees({
    initialWorktrees,
    disabled: disableWatchers,
  });

  useEffect(() => {
    if (worktrees.length > 0 || state.worktrees.length > 0) {
      dispatch({ type: "SET_WORKTREES", worktrees });
    }
  }, [worktrees]);

  const screen = useScreenSize();
  const width = screenSize?.width ?? screen.width ?? 100;
  const height = screenSize?.height ?? screen.height ?? 30;
  const fileWatcherRef = useRef<FileWatcher | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  // Set up file watcher and scanner
  useEffect(() => {
    if (disableWatchers) return;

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
  }, [projectFilter, disableWatchers]);

  // Tick timer for elapsed time and idle detection
  useEffect(() => {
    if (disableWatchers) return;
    const interval = setInterval(() => {
      dispatch({ type: "TICK" });
    }, 1000);
    return () => clearInterval(interval);
  }, [disableWatchers]);

  // Team data polling — check for tasks/inbox every 5s
  useEffect(() => {
    if (disableWatchers) return;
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
  }, [state.agents.size, disableWatchers]);

  // Keyboard input - active when stdin raw mode is supported (works in TTY & ink-testing-library)
  const { isRawModeSupported } = useStdin();
  const isInputActive = !disableInput && isRawModeSupported;
  useInput(
    (input, key) => {
      // Phase 1: Worktree selector overlay intercepts navigation/selection
      if (showWorktreeSelector) {
        if (key.upArrow || input === "k") {
          setWorktreeSelectorIndex((prev) => Math.max(0, prev - 1));
          return;
        }
        if (key.downArrow || input === "j") {
          setWorktreeSelectorIndex((prev) => Math.min(state.worktrees.length, prev + 1));
          return;
        }
        if (key.return) {
          if (worktreeSelectorIndex === 0) {
            dispatch({ type: "SELECT_WORKTREE", worktreePath: null });
          } else {
            const target = state.worktrees[worktreeSelectorIndex - 1];
            if (target) {
              dispatch({ type: "SELECT_WORKTREE", worktreePath: target.path });
            }
          }
          setShowWorktreeSelector(false);
          return;
        }
        if (key.escape || input === "w" || input === "q") {
          setShowWorktreeSelector(false);
          return;
        }
        return;
      }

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

      if (input === "w") {
        const currentIdx = state.selectedWorktree
          ? state.worktrees.findIndex((wt) => wt.path === state.selectedWorktree)
          : -1;
        setWorktreeSelectorIndex(currentIdx >= 0 ? currentIdx + 1 : 0);
        setShowWorktreeSelector(true);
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
        } else if (state.selectedWorktree) {
          dispatch({ type: "SELECT_WORKTREE", worktreePath: null });
        } else if (state.viewMode === "history" && state.agents.size > 0) {
          // Go back to history browser (clear loaded agents)
          dispatch({ type: "SET_HISTORY_AGENTS", agents: new Map() });
        } else if (state.viewMode === "history") {
          dispatch({ type: "TOGGLE_VIEW" });
        }
      }
    },
    { isActive: isInputActive }
  );

  const contentHeight = Math.max(1, height - 4); // Header + footer

  const body = (
    <>
      <Header state={state} />
      <Box flexGrow={1}>
        {showWorktreeSelector ? (
          <WorktreeSelector
            worktrees={state.worktrees}
            agents={state.agents.values()}
            selectedWorktreePath={state.selectedWorktree}
            selectedIndex={worktreeSelectorIndex}
          />
        ) : state.viewMode === "history" && state.agents.size === 0 ? (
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
    </>
  );

  if (screenSize) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {body}
      </Box>
    );
  }

  return <FullScreenBox flexDirection="column">{body}</FullScreenBox>;
}
