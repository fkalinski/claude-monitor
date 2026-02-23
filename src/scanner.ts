import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentDiscovery } from "./types.js";

const COMPACT_PATTERN = /^acompact-/;
const SESSION_ID_RE = /\/([0-9a-f-]{36})\/subagents\/agent-/;
const PARENT_PATH_RE = /^(.+)\/([0-9a-f-]{36})\/subagents\/agent-/;

function getBasePath(): string {
  const uid = process.getuid?.() ?? 502;
  return `/private/tmp/claude-${uid}`;
}

function decodeProjectName(encoded: string): string {
  // Directory names like "-Users-fkalinski-dev-fkalinski-likec4"
  // or "-Users-fkalinski-dev-AdminExperience-admin-console"
  // Match "Users-<name>-<knownDir>-" prefix and take everything after
  const parts = encoded.split("-").filter(Boolean);

  const knownDirs = ["dev", "code", "projects", "src", "repos", "work"];
  // Pattern: Users, <username>, <knownDir> — skip those and take the rest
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

export function deriveParentJsonlPath(subagentJsonlPath: string): { parentPath: string; sessionId: string } | null {
  const match = subagentJsonlPath.match(PARENT_PATH_RE);
  if (!match) return null;
  const projectDir = match[1]!;
  const sessionId = match[2]!;
  return { parentPath: `${projectDir}/${sessionId}.jsonl`, sessionId };
}

export function scanForAgents(projectFilter?: string): AgentDiscovery[] {
  const basePath = getBasePath();
  const agents: AgentDiscovery[] = [];
  const seenParentSessions = new Set<string>();

  let projectDirs: string[];
  try {
    projectDirs = fs.readdirSync(basePath);
  } catch {
    return agents;
  }

  for (const projDir of projectDirs) {
    const projectName = decodeProjectName(projDir);

    if (projectFilter && !projectName.includes(projectFilter)) {
      continue;
    }

    const tasksDir = path.join(basePath, projDir, "tasks");
    let entries: string[];
    try {
      entries = fs.readdirSync(tasksDir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.endsWith(".output")) continue;

      const agentId = entry.replace(".output", "");
      if (COMPACT_PATTERN.test(agentId)) continue;

      const symlinkPath = path.join(tasksDir, entry);
      let jsonlPath: string;
      try {
        jsonlPath = fs.readlinkSync(symlinkPath);
      } catch {
        continue;
      }

      // Verify the JSONL file exists
      try {
        fs.statSync(jsonlPath);
      } catch {
        continue;
      }

      const sessionMatch = jsonlPath.match(SESSION_ID_RE);
      const sessionId = sessionMatch?.[1] ?? null;
      agents.push({ agentId, jsonlPath, projectName, sessionId });

      // Derive parent agent from subagent path
      if (sessionId && !seenParentSessions.has(sessionId)) {
        const parent = deriveParentJsonlPath(jsonlPath);
        if (parent) {
          try {
            fs.statSync(parent.parentPath);
            seenParentSessions.add(sessionId);
            agents.push({
              agentId: "parent-" + sessionId.slice(0, 7),
              jsonlPath: parent.parentPath,
              projectName,
              sessionId,
              isParent: true,
            });
          } catch {
            // Parent JSONL doesn't exist
          }
        }
      }
    }
  }

  return agents;
}

export type ScannerCallback = (
  event: "added" | "removed",
  agent: AgentDiscovery
) => void;

export function watchForAgents(
  callback: ScannerCallback,
  projectFilter?: string
): () => void {
  const basePath = getBasePath();
  const knownAgents = new Map<string, AgentDiscovery>();
  const watchers: fs.FSWatcher[] = [];

  // Initial scan
  const initial = scanForAgents(projectFilter);
  for (const agent of initial) {
    knownAgents.set(agent.agentId, agent);
    callback("added", agent);
  }

  // Watch each project's tasks dir for changes
  function watchProjectTasks(projDir: string) {
    const tasksDir = path.join(basePath, projDir, "tasks");
    try {
      const watcher = fs.watch(tasksDir, () => {
        rescan();
      });
      watchers.push(watcher);
    } catch {
      // Directory might not exist yet
    }
  }

  function rescan() {
    const current = scanForAgents(projectFilter);
    const currentIds = new Set(current.map((a) => a.agentId));

    // New agents
    for (const agent of current) {
      if (!knownAgents.has(agent.agentId)) {
        knownAgents.set(agent.agentId, agent);
        callback("added", agent);
      }
    }

    // Removed agents
    for (const [id, agent] of knownAgents) {
      if (!currentIds.has(id)) {
        knownAgents.delete(id);
        callback("removed", agent);
      }
    }
  }

  // Watch the base path for new project dirs
  try {
    const baseDirs = fs.readdirSync(basePath);
    for (const d of baseDirs) {
      const projectName = decodeProjectName(d);
      if (projectFilter && !projectName.includes(projectFilter)) continue;
      watchProjectTasks(d);
    }

    const baseWatcher = fs.watch(basePath, (_, filename) => {
      if (filename) {
        const projectName = decodeProjectName(filename);
        if (!projectFilter || projectName.includes(projectFilter)) {
          watchProjectTasks(filename);
          rescan();
        }
      }
    });
    watchers.push(baseWatcher);
  } catch {
    // Base path might not exist
  }

  // Polling fallback every 2s
  const pollInterval = setInterval(rescan, 2000);

  return () => {
    clearInterval(pollInterval);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  };
}
