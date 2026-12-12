import readline from "node:readline";
import { confineRequestedRoots } from "./canonical.js";
import { createClaudeMonitorFeedProvider, defaultTelemetryRoots } from "./provider.js";
import type { FeedContext, FeedProvider, FeedQuery, FeedStdioIo } from "./types.js";

interface StdioRequest {
  id?: string | number | null;
  op?: string;
  sourceId?: string;
  query?: FeedQuery;
  ctx?: { mode?: "local" | "cloud-readonly"; roots?: string[] };
}

export interface FeedStdioServerOptions {
  defaultRoots?: string[];
  mode?: "local" | "cloud-readonly";
  clock?: { nowIso: () => string; nowMs?: () => number };
}

function writeJsonLine(out: NodeJS.WritableStream, payload: unknown): void {
  out.write(`${JSON.stringify(payload)}\n`);
}

function normalizeRequestContext(
  rawCtx: StdioRequest["ctx"],
  configuredRoots: readonly string[],
  defaultMode: "local" | "cloud-readonly",
  clock: { nowIso: () => string; nowMs?: () => number }
): FeedContext {
  if (rawCtx?.roots !== undefined && !Array.isArray(rawCtx.roots)) {
    throw new Error("ctx.roots must be an array of path strings");
  }
  const roots = confineRequestedRoots(
    Array.isArray(rawCtx?.roots) && rawCtx.roots.length > 0 ? rawCtx.roots : undefined,
    configuredRoots
  );

  return {
    mode: rawCtx?.mode === "cloud-readonly" ? "cloud-readonly" : defaultMode,
    clock,
    git: {},
    github: {},
    roots,
  };
}

export function runFeedStdioServer(
  provider: FeedProvider,
  io: FeedStdioIo,
  options: FeedStdioServerOptions = {}
): Promise<void> {
  const explicitRoots = Array.isArray(options.defaultRoots) ? [...options.defaultRoots] : [];
  const configuredRoots = Array.isArray(options.defaultRoots)
    ? [...options.defaultRoots]
    : defaultTelemetryRoots();
  const defaultMode = options.mode === "cloud-readonly" ? "cloud-readonly" : "local";
  const clock = options.clock ?? {
    nowIso: () => new Date().toISOString(),
    nowMs: () => Date.now(),
  };

  let activeWatchKey = "";
  let stopWatch: (() => void) | null = null;

  const ensureWatch = (roots: readonly string[]): void => {
    if (roots.length === 0) return;
    const key = roots.join("\0");
    if (key === activeWatchKey && stopWatch) return;
    if (stopWatch) {
      stopWatch();
      stopWatch = null;
    }
    activeWatchKey = key;
    stopWatch = provider.watch(
      (change) => {
        writeJsonLine(io.stdout, {
          op: "changed",
          schema: change.schema,
          sourceIds: change.sourceIds,
          rev: change.rev,
        });
      },
      {
        mode: defaultMode,
        clock,
        git: {},
        github: {},
        roots: [...roots],
      }
    );
  };

  const rl = readline.createInterface({
    input: io.stdin,
    crlfDelay: Infinity,
  });

  let queue: Promise<void> = Promise.resolve();

  const handleRequest = async (req: StdioRequest): Promise<void> => {
    const id = req.id ?? null;
    try {
      switch (req.op) {
        case "descriptor": {
          writeJsonLine(io.stdout, { id, ok: true, result: provider.descriptor() });
          return;
        }
        case "snapshot": {
          if (typeof req.sourceId !== "string" || !req.sourceId) {
            throw new Error("snapshot requires a non-empty sourceId");
          }
          const ctx = normalizeRequestContext(req.ctx, explicitRoots, defaultMode, clock);
          ensureWatch(ctx.roots);
          const page = await provider.snapshot(req.sourceId, ctx);
          writeJsonLine(io.stdout, { id, ok: true, result: page });
          return;
        }
        case "page": {
          if (typeof req.sourceId !== "string" || !req.sourceId) {
            throw new Error("page requires a non-empty sourceId");
          }
          const ctx = normalizeRequestContext(req.ctx, explicitRoots, defaultMode, clock);
          ensureWatch(ctx.roots);
          const page = await provider.page(req.sourceId, req.query ?? {}, ctx);
          writeJsonLine(io.stdout, { id, ok: true, result: page });
          return;
        }
        case "command": {
          writeJsonLine(io.stdout, {
            id,
            ok: false,
            error: "Read-only feed: commands are not supported",
          });
          return;
        }
        case "paneTool": {
          writeJsonLine(io.stdout, {
            id,
            ok: false,
            error: "No panes declared by monitor.sessions feed",
          });
          return;
        }
        default: {
          writeJsonLine(io.stdout, {
            id,
            ok: false,
            error: `Unsupported op '${String(req.op)}'`,
          });
        }
      }
    } catch (err) {
      writeJsonLine(io.stdout, {
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  rl.on("line", (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: StdioRequest;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        writeJsonLine(io.stdout, { id: null, ok: false, error: "Request must be a JSON object" });
        return;
      }
      parsed = obj as StdioRequest;
    } catch {
      writeJsonLine(io.stdout, { id: null, ok: false, error: "Invalid JSON request" });
      return;
    }
    queue = queue.then(() => handleRequest(parsed));
  });

  if (explicitRoots.length > 0) {
    ensureWatch(explicitRoots);
  }

  return new Promise<void>((resolve) => {
    rl.once("close", () => {
      void queue.finally(() => {
        if (stopWatch) {
          stopWatch();
          stopWatch = null;
        }
        resolve();
      });
    });
  });
}

export interface ParsedFeedCliArgs {
  stdio: boolean;
  help: boolean;
  roots: string[];
  unknownArg?: string;
}

export function parseFeedCliArgs(argv: readonly string[]): ParsedFeedCliArgs {
  let stdio = false;
  let help = false;
  const roots: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--stdio") {
      stdio = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--root" && argv[i + 1]) {
      roots.push(argv[++i]!);
    } else if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length);
      if (val) roots.push(val);
    } else {
      return { stdio, help, roots, unknownArg: arg };
    }
  }

  return { stdio, help, roots };
}

export async function runFeedCli(argv: readonly string[], io: FeedStdioIo): Promise<number> {
  const parsed = parseFeedCliArgs(argv);
  const errOut = io.stderr ?? io.stdout;

  if (parsed.help) {
    io.stdout.write(
      "Usage: claude-monitor feed --stdio [--root <dir> ...]\n\n" +
        "Serve read-only feed-provider@1 telemetry over NDJSON stdio.\n"
    );
    return 0;
  }

  if (parsed.unknownArg) {
    errOut.write(`Unknown feed option: ${parsed.unknownArg}\n`);
    return 2;
  }

  if (!parsed.stdio) {
    errOut.write("Missing required --stdio flag. Usage: claude-monitor feed --stdio\n");
    return 2;
  }

  const hasExplicitRoots = parsed.roots.length > 0;
  const configuredRoots = hasExplicitRoots ? parsed.roots : defaultTelemetryRoots();
  const provider = createClaudeMonitorFeedProvider({
    roots: configuredRoots,
  });
  await runFeedStdioServer(provider, io, {
    defaultRoots: hasExplicitRoots ? parsed.roots : undefined,
  });
  return 0;
}
