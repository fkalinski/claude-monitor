import type {
  JsonlLine,
  ContentBlockToolUse,
  AgentEvent,
  TokenUsage,
  SpawnInfo,
} from "./types.js";

export function parseJsonlLine(raw: string): JsonlLine | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as JsonlLine;
  } catch {
    return null;
  }
}

export function extractTaskDescription(line: JsonlLine): string | null {
  if (line.type !== "user") return null;
  const content = line.message?.content;
  if (typeof content === "string") {
    // First user message is the task prompt - take first line, truncated
    const firstLine = content.split("\n")[0] ?? "";
    return firstLine.length > 120
      ? firstLine.slice(0, 117) + "..."
      : firstLine;
  }
  return null;
}

export function extractActivity(line: JsonlLine): AgentEvent | null {
  const ts = line.timestamp ? new Date(line.timestamp).getTime() : Date.now();

  // Handle progress lines (e.g. hook_progress events)
  if (line.type === "progress") {
    const data = (line as unknown as { data?: { type?: string; hookName?: string } }).data;
    if (data) {
      const summary = data.hookName
        ? `Hook: ${data.hookName}`
        : data.type ?? "progress";
      return { timestamp: ts, type: "system", summary };
    }
    return null;
  }

  if (line.type !== "assistant") return null;
  const content = line.message?.content;
  if (!Array.isArray(content)) return null;

  for (const block of content) {
    if (block.type === "tool_use") {
      const toolBlock = block as ContentBlockToolUse;
      return {
        timestamp: ts,
        type: "tool_use",
        summary: summarizeToolUse(toolBlock.name, toolBlock.input),
        toolName: toolBlock.name,
      };
    }
    if (block.type === "text" && (block as { text: string }).text) {
      const text = (block as { text: string }).text;
      const summary =
        text.length > 100 ? text.slice(0, 97) + "..." : text;
      return {
        timestamp: ts,
        type: "text",
        summary,
      };
    }
  }
  return null;
}

export function extractTokens(
  line: JsonlLine,
  seenRequestIds: Set<string>
): TokenUsage | null {
  if (line.type !== "assistant") return null;
  const usage = line.message?.usage;
  if (!usage) return null;

  // Deduplicate by requestId - same API call emits multiple lines with same requestId
  if (line.requestId) {
    if (seenRequestIds.has(line.requestId)) return null;
    seenRequestIds.add(line.requestId);
  }

  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheCreate: usage.cache_creation_input_tokens ?? 0,
  };
}

export function summarizeToolUse(
  name: string,
  input: Record<string, unknown>
): string {
  switch (name) {
    case "Read":
      return `Reading ${truncPath(input.file_path as string)}`;
    case "Write":
      return `Writing ${truncPath(input.file_path as string)}`;
    case "Edit":
      return `Editing ${truncPath(input.file_path as string)}`;
    case "Bash":
      return `Running: ${truncStr(input.command as string, 60)}`;
    case "Glob":
      return `Searching files: ${input.pattern}`;
    case "Grep":
      return `Searching for: ${truncStr(input.pattern as string, 40)}`;
    case "WebSearch":
      return `Web search: ${truncStr(input.query as string, 50)}`;
    case "WebFetch":
      return `Fetching: ${truncStr(input.url as string, 50)}`;
    case "Task":
      return `Spawning agent: ${truncStr(input.description as string, 40)}`;
    case "NotebookEdit":
      return `Editing notebook: ${truncPath(input.notebook_path as string)}`;
    default:
      if (name.startsWith("mcp__")) {
        const parts = name.split("__");
        return `MCP ${parts[1]}: ${parts[2] ?? name}`;
      }
      return name;
  }
}

function truncPath(p: unknown): string {
  if (typeof p !== "string") return "?";
  const parts = p.split("/");
  if (parts.length <= 3) return p;
  return ".../" + parts.slice(-2).join("/");
}

function truncStr(s: unknown, max: number): string {
  if (typeof s !== "string") return "?";
  return s.length > max ? s.slice(0, max - 3) + "..." : s;
}

export function extractSpawnInfo(line: JsonlLine): SpawnInfo[] {
  if (line.type !== "assistant") return [];
  const content = line.message?.content;
  if (!Array.isArray(content)) return [];

  const results: SpawnInfo[] = [];
  for (const block of content) {
    if (block.type !== "tool_use") continue;
    const toolBlock = block as ContentBlockToolUse;
    if (toolBlock.name !== "Task") continue;
    const input = toolBlock.input;
    results.push({
      agentName: (input.name as string) ?? "",
      subagentType: (input.subagent_type as string) ?? "",
      teamName: (input.team_name as string) ?? "",
      description: (input.description as string) ?? "",
    });
  }
  return results;
}

export function extractWorktreeName(cwd: string): string {
  const claudeWtMatch = cwd.match(/\.claude\/worktrees\/([^/]+)/);
  if (claudeWtMatch) return claudeWtMatch[1]!;
  const dotWtMatch = cwd.match(/\.worktrees\/([^/]+)/);
  if (dotWtMatch) return dotWtMatch[1]!;
  const dirWtMatch = cwd.match(/\/worktrees\/([^/]+)/);
  if (dirWtMatch) return dirWtMatch[1]!;
  const siblingMatch = cwd.match(/ascii-cloud-([^/]+)/);
  if (siblingMatch) return siblingMatch[1]!;
  return "";
}

export function extractTeamName(line: JsonlLine): string | null {
  if (line.type !== "assistant") return null;
  const content = line.message?.content;
  if (!Array.isArray(content)) return null;

  for (const block of content) {
    if (block.type !== "tool_use") continue;
    const toolBlock = block as ContentBlockToolUse;
    if (toolBlock.name !== "TeamCreate") continue;
    const teamName = toolBlock.input.team_name;
    if (typeof teamName === "string") return teamName;
  }
  return null;
}
