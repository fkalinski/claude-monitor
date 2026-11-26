export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
}

export interface AgentEvent {
  timestamp: number;
  type: "tool_use" | "text" | "tool_result" | "error" | "system";
  summary: string;
  toolName?: string;
}

export type AgentStatus = "running" | "idle" | "done" | "error";

export interface ToolStats {
  calls: number;
  errors: number;
}

export interface AgentState {
  id: string;
  slug: string;
  model: string;
  status: AgentStatus;
  startTime: number;
  lastActivityTime: number;
  tokens: TokenUsage;
  currentActivity: string;
  recentEvents: AgentEvent[];
  taskDescription: string;
  turnCount: number;
  toolCallCount: number;
  seenRequestIds: Set<string>;
  jsonlPath: string;
  projectName: string;
  toolStats: Map<string, ToolStats>;
  errorCount: number;
  lastToolName: string;
  tokenSnapshots: number[];
  tokenSnapshotTime: number;
  lastContextSize: number;
  sessionId: string | null;
  isParent: boolean;
  agentName: string;
  subagentType: string;
  teamName: string;
  unreadMessages: number;
  cwd: string;
  gitBranch: string;
  worktreeName: string;
}

export interface WorktreeInfo {
  path: string;
  name: string;
  branch: string;
  head: string;
  isCurrent: boolean;
  isBare?: boolean;
}

export type ViewMode = "live" | "history";

export interface AppState {
  agents: Map<string, AgentState>;
  selectedIndex: number;
  detailOpen: boolean;
  viewMode: ViewMode;
  showCompleted: boolean;
  sortBy: "time" | "tokens" | "activity" | "cost" | "errors" | "branch";
  filterText: string;
  filterActive: boolean;
  treeView: boolean;
  collapsedSessions: Set<string>;
  spawnInfo: Map<string, SpawnInfo[]>;
  teamData: Map<string, TeamData>;
  worktrees: WorktreeInfo[];
  selectedWorktree: string | null;
}

export interface SpawnInfo {
  agentName: string;
  subagentType: string;
  teamName: string;
  description: string;
}

export interface TeamTask {
  id: string;
  subject: string;
  status: string;
  owner?: string;
  blocks: string[];
  blockedBy: string[];
}

export interface InboxMessage {
  from: string;
  text: string;
  summary: string;
  timestamp: string;
  read: boolean;
}

export interface TeamData {
  teamName: string;
  tasks: TeamTask[];
  inbox: Map<string, InboxMessage[]>;
}

// JSONL line types matching actual Claude Code format
export interface ContentBlockText {
  type: "text";
  text: string;
}

export interface ContentBlockToolUse {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ContentBlockToolResult {
  type: "tool_result";
  tool_use_id: string;
  content?: string | Array<{ type: string; text?: string }>;
}

export type ContentBlock =
  | ContentBlockText
  | ContentBlockToolUse
  | ContentBlockToolResult;

export interface JsonlUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface JsonlMessage {
  role: string;
  content: string | ContentBlock[];
  model?: string;
  usage?: JsonlUsage;
  id?: string;
  stop_reason?: string;
}

export interface JsonlLine {
  type: "user" | "assistant" | "progress" | "system";
  message: JsonlMessage;
  agentId?: string;
  slug?: string;
  sessionId?: string;
  requestId?: string;
  timestamp?: string;
  uuid?: string;
  isSidechain?: boolean;
}

export interface AgentDiscovery {
  agentId: string;
  jsonlPath: string;
  projectName: string;
  sessionId: string | null;
  isParent?: boolean;
}

export type AppAction =
  | { type: "AGENT_DISCOVERED"; agent: AgentDiscovery }
  | { type: "AGENT_LINE"; agentId: string; line: JsonlLine }
  | { type: "AGENT_REMOVED"; agentId: string }
  | { type: "TICK" }
  | { type: "SELECT_NEXT" }
  | { type: "SELECT_PREV" }
  | { type: "TOGGLE_DETAIL" }
  | { type: "CLOSE_DETAIL" }
  | { type: "TOGGLE_VIEW" }
  | { type: "TOGGLE_COMPLETED" }
  | { type: "CYCLE_SORT" }
  | { type: "SET_HISTORY_AGENTS"; agents: Map<string, AgentState> }
  | { type: "START_FILTER" }
  | { type: "UPDATE_FILTER"; text: string }
  | { type: "CLEAR_FILTER" }
  | { type: "TOGGLE_TREE" }
  | { type: "TOGGLE_COLLAPSE"; sessionId: string }
  | { type: "TEAM_DATA_LOADED"; sessionId: string; data: TeamData }
  | { type: "SET_WORKTREES"; worktrees: WorktreeInfo[] }
  | { type: "SELECT_WORKTREE"; worktreePath: string | null };

export type TreeItem =
  | { kind: "group"; sessionId: string; slug: string; agents: AgentState[]; totalCost: number; totalTokens: number; hasRunning: boolean; collapsed: boolean; parentAgent?: AgentState }
  | { kind: "agent"; agent: AgentState; depth: number; isLast: boolean };
