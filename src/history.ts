import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { AgentState } from "./types.js";
import {
  parseJsonlLine,
  extractActivity,
  extractTaskDescription,
  extractTokens,
} from "./parser.js";

export interface HistorySession {
  sessionId: string;
  projectPath: string;
  projectName: string;
  agentCount: number;
  timestamp: number;
}

export function listHistorySessions(): HistorySession[] {
  const projectsDir = path.join(os.homedir(), ".claude", "projects");
  const sessions: HistorySession[] = [];

  let projectDirs: string[];
  try {
    projectDirs = fs.readdirSync(projectsDir);
  } catch {
    return sessions;
  }

  for (const projDir of projectDirs) {
    const projPath = path.join(projectsDir, projDir);
    let sessionDirs: string[];
    try {
      sessionDirs = fs.readdirSync(projPath);
    } catch {
      continue;
    }

    for (const sessionDir of sessionDirs) {
      // Session dirs are UUIDs
      if (!sessionDir.match(/^[0-9a-f-]{36}$/)) continue;

      const subagentsDir = path.join(projPath, sessionDir, "subagents");
      let agentFiles: string[];
      try {
        agentFiles = fs
          .readdirSync(subagentsDir)
          .filter((f) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }

      if (agentFiles.length === 0) continue;

      // Get timestamp from the first agent file
      let timestamp = 0;
      try {
        const stat = fs.statSync(path.join(subagentsDir, agentFiles[0]!));
        timestamp = stat.mtimeMs;
      } catch {
        // ignore
      }

      const projectName = decodeProjectName(projDir);

      sessions.push({
        sessionId: sessionDir,
        projectPath: path.join(projPath, sessionDir),
        projectName,
        agentCount: agentFiles.length,
        timestamp,
      });
    }
  }

  // Sort by most recent first
  sessions.sort((a, b) => b.timestamp - a.timestamp);
  return sessions;
}

const SESSION_ID_RE = /\/([0-9a-f-]{36})(?:\/|$)/;

export function loadSessionAgents(
  sessionPath: string
): Map<string, AgentState> {
  const subagentsDir = path.join(sessionPath, "subagents");
  const agents = new Map<string, AgentState>();

  let files: string[];
  try {
    files = fs
      .readdirSync(subagentsDir)
      .filter((f) => f.endsWith(".jsonl"));
  } catch {
    return agents;
  }

  for (const file of files) {
    const agentId = file.replace("agent-", "").replace(".jsonl", "");
    const filePath = path.join(subagentsDir, file);

    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }

    const sessionMatch = sessionPath.match(SESSION_ID_RE);
    const sessionId = sessionMatch?.[1] ?? null;

    const agent: AgentState = {
      id: agentId,
      slug: "",
      model: "",
      status: "done",
      startTime: 0,
      lastActivityTime: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
      currentActivity: "Completed",
      recentEvents: [],
      taskDescription: "",
      turnCount: 0,
      toolCallCount: 0,
      seenRequestIds: new Set(),
      jsonlPath: filePath,
      projectName: "",
      toolStats: new Map(),
      errorCount: 0,
      lastToolName: "",
      tokenSnapshots: [],
      tokenSnapshotTime: 0,
      lastContextSize: 0,
      sessionId,
      isParent: false,
      agentName: "",
      subagentType: "",
      teamName: "",
      unreadMessages: 0,
      cwd: "",
      gitBranch: "",
      worktreeName: "",
    };

    const lines = content.split("\n").filter((l) => l.trim());
    for (const raw of lines) {
      const line = parseJsonlLine(raw);
      if (!line) continue;

      const ts = line.timestamp
        ? new Date(line.timestamp).getTime()
        : Date.now();

      if (!agent.startTime) agent.startTime = ts;
      agent.lastActivityTime = ts;

      agent.slug = line.slug || agent.slug;
      agent.model = line.message?.model || agent.model;
      agent.sessionId = agent.sessionId || line.sessionId || null;

      if (!agent.taskDescription && line.type === "user") {
        agent.taskDescription =
          extractTaskDescription(line) || agent.taskDescription;
      }

      const event = extractActivity(line);
      if (event) {
        agent.currentActivity = event.summary;
        if (event.type === "tool_use") {
          agent.toolCallCount++;
          if (event.toolName) {
            agent.lastToolName = event.toolName;
            const existing = agent.toolStats.get(event.toolName) ?? { calls: 0, errors: 0 };
            agent.toolStats.set(event.toolName, { ...existing, calls: existing.calls + 1 });
          }
        }
        agent.recentEvents.push(event);
        if (agent.recentEvents.length > 50) {
          agent.recentEvents.splice(0, agent.recentEvents.length - 50);
        }
      }

      if (line.type === "user" && agent.taskDescription) {
        agent.turnCount++;
      }

      // Check for errors in tool results
      if (line.type === "user" && Array.isArray(line.message?.content)) {
        for (const block of line.message.content) {
          if (
            typeof block === "object" &&
            block !== null &&
            "is_error" in block &&
            (block as { is_error?: boolean }).is_error === true
          ) {
            agent.errorCount++;
            if (agent.lastToolName) {
              const existing = agent.toolStats.get(agent.lastToolName) ?? { calls: 0, errors: 0 };
              agent.toolStats.set(agent.lastToolName, { ...existing, errors: existing.errors + 1 });
            }
            break;
          }
        }
      }

      const tokenDelta = extractTokens(line, agent.seenRequestIds);
      if (tokenDelta) {
        agent.tokens.input += tokenDelta.input;
        agent.tokens.output += tokenDelta.output;
        agent.tokens.cacheRead += tokenDelta.cacheRead;
        agent.tokens.cacheCreate += tokenDelta.cacheCreate;
      }

      // Capture context size
      if (line.type === "assistant" && line.message?.usage) {
        const u = line.message.usage;
        agent.lastContextSize = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      }
    }

    agent.currentActivity = "Completed";
    agents.set(agentId, agent);
  }

  return agents;
}

function decodeProjectName(encoded: string): string {
  // Directory names like "-Users-fkalinski-dev-fkalinski-likec4"
  // or "-Users-fkalinski-dev-AdminExperience-admin-console"
  // Match "Users-<name>-<knownDir>-" prefix and take everything after
  const parts = encoded.split("-").filter(Boolean);

  const knownDirs = ["dev", "code", "projects", "src", "repos", "work"];
  if (
    parts.length >= 4 &&
    parts[0] === "Users" &&
    knownDirs.includes(parts[2]!)
  ) {
    const rest = parts.slice(3);
    if (rest.length > 0) return rest.join("-");
  }

  // Fallback: last 2 segments joined by "-"
  if (parts.length >= 2) {
    return parts.slice(-2).join("-");
  }
  return parts[parts.length - 1] ?? encoded;
}
