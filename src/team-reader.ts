import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { TeamTask, InboxMessage, TeamData } from "./types.js";

const CLAUDE_DIR = path.join(os.homedir(), ".claude");

export function loadTasks(teamName: string): TeamTask[] {
  const tasksDir = path.join(CLAUDE_DIR, "tasks", teamName);
  let entries: string[];
  try {
    entries = fs.readdirSync(tasksDir);
  } catch {
    return [];
  }

  const tasks: TeamTask[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = fs.readFileSync(path.join(tasksDir, entry), "utf-8");
      const data = JSON.parse(raw) as Record<string, unknown>;
      tasks.push({
        id: String(data.id ?? entry.replace(".json", "")),
        subject: String(data.subject ?? ""),
        status: String(data.status ?? "pending"),
        owner: data.owner ? String(data.owner) : undefined,
        blocks: Array.isArray(data.blocks) ? data.blocks.map(String) : [],
        blockedBy: Array.isArray(data.blockedBy) ? data.blockedBy.map(String) : [],
      });
    } catch {
      // Skip malformed files
    }
  }

  tasks.sort((a, b) => {
    const numA = parseInt(a.id, 10);
    const numB = parseInt(b.id, 10);
    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
    return a.id.localeCompare(b.id);
  });

  return tasks;
}

export function loadInbox(teamName: string): Map<string, InboxMessage[]> {
  const inboxDir = path.join(CLAUDE_DIR, "teams", teamName, "inboxes");
  const result = new Map<string, InboxMessage[]>();

  let entries: string[];
  try {
    entries = fs.readdirSync(inboxDir);
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const memberName = entry.replace(".json", "");
    try {
      const raw = fs.readFileSync(path.join(inboxDir, entry), "utf-8");
      const data = JSON.parse(raw) as unknown;
      if (!Array.isArray(data)) continue;

      const messages: InboxMessage[] = data
        .filter((m: unknown): m is Record<string, unknown> => typeof m === "object" && m !== null)
        .map((m) => ({
          from: String(m.from ?? ""),
          text: String(m.content ?? m.text ?? ""),
          summary: String(m.summary ?? ""),
          timestamp: String(m.timestamp ?? ""),
          read: Boolean(m.read),
        }));
      result.set(memberName, messages);
    } catch {
      // Skip malformed files
    }
  }

  return result;
}

export function loadTeamData(teamName: string): TeamData | null {
  const tasks = loadTasks(teamName);
  const inbox = loadInbox(teamName);

  if (tasks.length === 0 && inbox.size === 0) return null;

  return { teamName, tasks, inbox };
}
