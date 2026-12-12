import fs from "node:fs";
import path from "node:path";
import {
  QuotaPoolTracker,
  SwarmTelemetryIngestor,
  extractTokens,
  parseAntigravityTranscriptLine,
  parseJsonlLine,
  type QuotaObservation,
  type QuotaPoolConfig,
  type QuotaPoolTier,
  type SwarmTelemetryEvent,
} from "../kernel/index.js";
import type { TokenUsage } from "../types.js";
import {
  extractSafeRepoName,
  isEncodedHomeDir,
  isLexicallyInsideRoots,
  isPathInsideRoots,
  redactToStableId,
  round4,
  roundUsd,
  sanitizeIdentifier,
  sanitizeRowString,
} from "./canonical.js";
import type { FeedSourceRef } from "./types.js";

const SKIP_DIRS = new Set([".git", ".cache", "node_modules", "dist", ".archspec-cache"]);
const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_FROM_SUBAGENT_RE = /\/([0-9a-f-]{36})\/subagents\/agent-[^/]+\.jsonl$/i;
const ANTIGRAVITY_LOG_RE = /\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i;

export interface SessionRow extends Record<string, unknown> {
  sessionId: string;
  provider: string;
  repo: string;
  branch: string;
  status: "running" | "idle" | "done" | "error";
  startedAt: string;
  lastActivityAt: string;
  tokensIn: number;
  tokensOut: number;
  cacheReadShare: number;
}

export interface QuotaRow extends Record<string, unknown> {
  poolId: string;
  provider: string;
  tier: QuotaPoolTier;
  usedShare: number;
  headroom: number;
  status: string;
  usedTokens: number;
  usedUsd: number;
}

export interface CostBucketRow extends Record<string, unknown> {
  bucketKey: string;
  day: string;
  lane: string;
  events: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheHitRatio: number;
  costUsd: number;
  cacheSavingsUsd: number;
}

export interface TelemetrySnapshotData {
  sessions: SessionRow[];
  quota: QuotaRow[];
  costBuckets: CostBucketRow[];
  sourceRefs: FeedSourceRef[];
  warnings: string[];
}

interface DiscoveredFile {
  root: string;
  absPath: string;
  relPath: string;
  mtimeMs: number;
  kind: "antigravity" | "jsonl";
}

function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
}

function inferProviderName(model: string, explicitProvider = ""): string {
  const explicit = sanitizeRowString(explicitProvider).toLowerCase();
  if (explicit) return explicit;
  const lower = model.toLowerCase();
  if (lower.startsWith("claude") || lower.includes("anthropic")) return "anthropic";
  if (lower.startsWith("gpt-") || lower.startsWith("o3") || lower.startsWith("o4") || lower.includes("codex")) {
    return "openai";
  }
  if (lower.startsWith("gemini")) return "google";
  if (lower.startsWith("grok")) return "xai";
  if (lower.startsWith("bedrock/")) return "bedrock";
  if (lower.startsWith("vertex/")) return "vertex";
  return "claude";
}

function inferDefaultTier(poolId: string, provider: string): QuotaPoolTier {
  const lower = `${poolId}:${provider}`.toLowerCase();
  if (lower.includes("bedrock") || lower.includes("byok") || lower.includes("enterprise")) {
    return "byok-enterprise";
  }
  if (lower.includes("free")) return "free-tier";
  if (lower.includes("antigravity") || lower.includes("claude") || lower.includes("codex") || lower.includes("subscription")) {
    return "subscription";
  }
  return "managed-cloud";
}

function computeCacheReadShare(tokens: TokenUsage): number {
  const totalInput = tokens.input + tokens.cacheRead + tokens.cacheCreate;
  if (totalInput <= 0) return 0;
  return round4(Math.min(1, Math.max(0, tokens.cacheRead / totalInput)));
}

function parseOptionalTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      return num > 1e14 ? Math.floor(num / 1_000_000) : num > 1e11 ? num : num * 1000;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function sanitizeRelSegment(segment: string): string {
  if (isEncodedHomeDir(segment)) {
    const safeRepo = extractSafeRepoName(undefined, segment);
    const stable = redactToStableId(segment, "proj");
    if (safeRepo) {
      const hex = stable.slice("proj-".length, "proj-".length + 8);
      return `${safeRepo}-${hex}`;
    }
    return stable;
  }
  const clean = sanitizeRowString(segment);
  if (clean) return clean;
  return redactToStableId(segment, "seg");
}

function toSafeRelPath(root: string, absPath: string): string {
  const rel = path.relative(path.resolve(root), path.resolve(absPath));
  const normalized =
    !rel || rel.startsWith("..") || path.isAbsolute(rel)
      ? path.basename(absPath)
      : rel.replace(/\\/g, "/");
  const safeSegments = normalized
    .split("/")
    .filter((s) => s.length > 0 && s !== "." && s !== "..")
    .map(sanitizeRelSegment);
  return safeSegments.length > 0 ? safeSegments.join("/") : redactToStableId(absPath, "ref");
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function discoverFilesInRoots(roots: readonly string[]): {
  files: DiscoveredFile[];
  quotaConfigFiles: Array<{ root: string; absPath: string; relPath: string }>;
  warnings: string[];
} {
  const files: DiscoveredFile[] = [];
  const quotaConfigFiles: Array<{ root: string; absPath: string; relPath: string }> = [];
  const warnings: string[] = [];
  const seenPaths = new Set<string>();

  const realRoots = roots
    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    .map((r) => safeRealpath(r));

  const recordFile = (rootReal: string, candidate: string, kind: "antigravity" | "jsonl"): void => {
    if (!isPathInsideRoots(candidate, realRoots)) return;
    const real = safeRealpath(candidate);
    if (seenPaths.has(real)) return;
    try {
      const stat = fs.statSync(real);
      if (!stat.isFile()) return;
      seenPaths.add(real);
      files.push({
        root: rootReal,
        absPath: real,
        relPath: toSafeRelPath(rootReal, real),
        mtimeMs: stat.mtimeMs,
        kind,
      });
    } catch {
      // Ignore vanished file
    }
  };

  for (const rawRoot of roots) {
    if (!rawRoot || !fs.existsSync(rawRoot)) {
      warnings.push(`telemetry root does not exist: ${sanitizeRowString(path.basename(rawRoot)) || "root"}`);
      continue;
    }
    const rootReal = safeRealpath(rawRoot);
    const activeRoots = [rootReal];

    const walk = (dir: string, depth: number): void => {
      if (depth > 8 || !isLexicallyInsideRoots(dir, activeRoots)) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (!isLexicallyInsideRoots(full, activeRoots)) continue;

        if (entry.isSymbolicLink()) {
          try {
            const linkTarget = fs.readlinkSync(full);
            const resolvedTarget = path.resolve(dir, linkTarget);
            if (!isLexicallyInsideRoots(resolvedTarget, activeRoots)) continue;
          } catch {
            continue;
          }
          if (!isPathInsideRoots(full, activeRoots)) continue;
        }

        if (entry.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;

        if (entry.name === "quota-pools.json" || (dir === rootReal && entry.name === "quota.json")) {
          if (!isPathInsideRoots(full, activeRoots)) continue;
          const real = safeRealpath(full);
          if (!seenPaths.has(real)) {
            seenPaths.add(real);
            quotaConfigFiles.push({
              root: rootReal,
              absPath: real,
              relPath: toSafeRelPath(rootReal, real),
            });
          }
          continue;
        }

        if (!entry.name.endsWith(".jsonl")) continue;
        const normalized = full.replace(/\\/g, "/");
        if (ANTIGRAVITY_LOG_RE.test(normalized)) {
          recordFile(rootReal, full, "antigravity");
        } else {
          recordFile(rootReal, full, "jsonl");
        }
      }
    };

    walk(rootReal, 0);
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, quotaConfigFiles, warnings };
}

function loadQuotaConfigs(
  quotaConfigFiles: readonly { root: string; absPath: string; relPath: string }[],
  tracker: QuotaPoolTracker,
  sourceRefs: FeedSourceRef[],
  warnings: string[]
): void {
  for (const cfgFile of quotaConfigFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgFile.absPath, "utf8")) as unknown;
      const poolsList: QuotaPoolConfig[] = Array.isArray(parsed)
        ? (parsed as QuotaPoolConfig[])
        : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).pools)
          ? ((parsed as Record<string, unknown>).pools as QuotaPoolConfig[])
          : parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).poolId === "string"
            ? [parsed as QuotaPoolConfig]
            : [];
      for (const pool of poolsList) {
        if (pool && typeof pool.poolId === "string" && pool.poolId.trim()) {
          tracker.registerPool({
            ...pool,
            poolId: sanitizeIdentifier(pool.poolId, "pool", "default"),
            provider: sanitizeRowString(pool.provider) || "unknown",
          });
        }
      }
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).observations)) {
        for (const obs of (parsed as Record<string, unknown>).observations as QuotaObservation[]) {
          if (obs && typeof obs.poolId === "string" && obs.poolId.trim()) {
            tracker.recordObservation({
              ...obs,
              poolId: sanitizeIdentifier(obs.poolId, "pool", "default"),
            });
          }
        }
      }
      sourceRefs.push({ kind: "quota-config", path: cfgFile.relPath });
    } catch {
      warnings.push(`failed to parse quota config: ${cfgFile.relPath}`);
    }
  }
}

function loadSidecarMeta(
  fileAbsPath: string,
  roots: readonly string[]
): { repo: string; branch: string; quotaPool: string; waveId: string; sliceId: string; epicId: string } {
  const out = { repo: "", branch: "", quotaPool: "", waveId: "", sliceId: "", epicId: "" };
  const normalized = fileAbsPath.replace(/\\/g, "/");
  if (!normalized.includes("/.system_generated/logs/")) return out;
  const convDir = path.resolve(path.dirname(fileAbsPath), "..", "..");
  if (!isPathInsideRoots(convDir, roots)) return out;

  for (const candidate of ["trajectory-meta.json", "epic.json", "meta.json", "quota.json"]) {
    const metaPath = path.join(convDir, candidate);
    if (!isPathInsideRoots(metaPath, roots)) continue;
    try {
      if (!fs.existsSync(metaPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      out.repo ||= extractSafeRepoName(parsed.cwd ?? parsed.repo ?? parsed.project);
      out.branch ||= sanitizeRowString(parsed.gitBranch ?? parsed.branch);
      out.quotaPool ||= sanitizeRowString(parsed.quotaPool ?? parsed.quota_pool ?? parsed.pool);
      out.waveId ||= sanitizeRowString(parsed.waveId ?? parsed.wave_id ?? parsed.wave);
      out.sliceId ||= sanitizeRowString(parsed.sliceId ?? parsed.slice_id ?? parsed.slice);
      out.epicId ||= sanitizeRowString(parsed.epicId ?? parsed.epic_id ?? parsed.epic);
    } catch {
      // Ignore malformed sidecar
    }
  }
  return out;
}

interface SessionAccumulator {
  sessionId: string;
  provider: string;
  repo: string;
  branch: string;
  status: "running" | "idle" | "done" | "error";
  minTs: number;
  maxTs: number;
  tokens: TokenUsage;
  seenRequestIds: Set<string>;
}

function inferSessionId(file: DiscoveredFile, firstLineSessionId?: string): string {
  if (firstLineSessionId) return sanitizeIdentifier(firstLineSessionId, "session", "session");
  const norm = file.absPath.replace(/\\/g, "/");
  const agMatch = norm.match(ANTIGRAVITY_LOG_RE);
  if (agMatch?.[1]) return sanitizeIdentifier(agMatch[1], "session", "session");
  const subMatch = norm.match(SESSION_FROM_SUBAGENT_RE);
  if (subMatch?.[1]) return sanitizeIdentifier(subMatch[1], "session", "session");
  const base = path.basename(file.absPath, ".jsonl");
  if (UUID_DIR_RE.test(base)) return base;
  return sanitizeIdentifier(base, "session", "session");
}

function prepareIngestLine(
  rawLine: string,
  fallbackMs: number,
  sidecarMeta: { quotaPool?: string; waveId?: string; sliceId?: string; epicId?: string } | null
): string | null {
  try {
    const parsed = JSON.parse(rawLine) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return rawLine;
    }
    const msg = parsed.message as Record<string, unknown> | undefined;
    // Skip non-telemetry Claude Code conversation lines (user prompts, progress, system)
    if (
      (parsed.type === "user" || parsed.type === "progress" || parsed.type === "system") &&
      parsed.tokens === undefined &&
      parsed.usage === undefined &&
      msg?.usage === undefined &&
      parsed.costUsd === undefined &&
      parsed.kind === undefined &&
      parsed.resourceSpans === undefined &&
      parsed.resourceLogs === undefined
    ) {
      return null;
    }

    const patched: Record<string, unknown> = { ...parsed };
    if (
      patched.timestamp === undefined &&
      patched.created_at === undefined &&
      patched.startTimeUnixNano === undefined
    ) {
      patched.timestamp = new Date(fallbackMs).toISOString();
    }
    if (sidecarMeta) {
      if (patched.epicId === undefined && patched.epic_id === undefined && sidecarMeta.epicId) {
        patched.epicId = sidecarMeta.epicId;
      }
      if (patched.waveId === undefined && patched.wave_id === undefined && sidecarMeta.waveId) {
        patched.waveId = sidecarMeta.waveId;
      }
      if (patched.sliceId === undefined && patched.slice_id === undefined && sidecarMeta.sliceId) {
        patched.sliceId = sidecarMeta.sliceId;
      }
      if (patched.quotaPool === undefined && patched.quota_pool === undefined && sidecarMeta.quotaPool) {
        patched.quotaPool = sidecarMeta.quotaPool;
      }
    }
    return JSON.stringify(patched);
  } catch {
    return rawLine;
  }
}

function determineLane(ev: SwarmTelemetryEvent): string {
  const attrLane = ev.attributes["swarm.lane"] ?? ev.attributes["lane"];
  if (typeof attrLane === "string" && attrLane.trim()) {
    const trimmed = attrLane.trim();
    const cleaned = sanitizeRowString(trimmed);
    if (!cleaned || /\s/.test(cleaned)) {
      return redactToStableId(trimmed, "lane");
    }
    return cleaned;
  }
  const raw =
    (ev.waveId && ev.waveId !== "unassigned" ? ev.waveId : "") ||
    (ev.sliceId && ev.sliceId !== "unassigned" ? ev.sliceId : "") ||
    ev.role ||
    ev.provider ||
    "";
  return sanitizeIdentifier(raw, "lane", "unassigned");
}

export function readTelemetrySnapshot(
  roots: readonly string[],
  nowMs: number
): TelemetrySnapshotData {
  const { files, quotaConfigFiles, warnings } = discoverFilesInRoots(roots);
  const sourceRefs: FeedSourceRef[] = [];
  const ingestor = new SwarmTelemetryIngestor();
  const tracker = new QuotaPoolTracker();
  const seenPools = new Set<string>();

  loadQuotaConfigs(quotaConfigFiles, tracker, sourceRefs, warnings);

  // Track pool configs registered by quota-pools.json so we don't overwrite explicit tiers/limits
  const registeredInConfig = new Set(tracker.getAllHeadroom(nowMs).map((p) => p.poolId));
  for (const id of registeredInConfig) seenPools.add(id);

  const sessionsMap = new Map<string, SessionAccumulator>();

  for (const file of files) {
    let content: string;
    try {
      content = fs.readFileSync(file.absPath, "utf8");
    } catch {
      warnings.push(`failed to read telemetry file: ${file.relPath}`);
      continue;
    }

    sourceRefs.push({
      kind: file.kind === "antigravity" ? "antigravity-jsonl" : "telemetry-jsonl",
      path: file.relPath,
      updatedAt: new Date(file.mtimeMs).toISOString(),
    });

    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const parentDirName = path.basename(path.dirname(file.absPath));
    const sidecarMeta = file.kind === "antigravity" ? loadSidecarMeta(file.absPath, roots) : null;

    for (const raw of lines) {
      // Feed into SwarmTelemetryIngestor for monitor.cost + monitor.quota
      const ingestible = prepareIngestLine(raw, file.mtimeMs, sidecarMeta);
      if (ingestible !== null) {
        ingestor.ingestLine(ingestible);
      }

      if (file.kind === "antigravity") {
        const convId = inferSessionId(file);
        const agEv = parseAntigravityTranscriptLine(raw, {
          conversationId: convId,
          filePath: file.relPath,
          defaultEpicId: sidecarMeta?.epicId,
          defaultWaveId: sidecarMeta?.waveId,
          defaultSliceId: sidecarMeta?.sliceId,
          defaultQuotaPool: sidecarMeta?.quotaPool,
        });
        const parsedRaw = parseJsonlLine(raw) as Record<string, unknown> | null;
        const explicitTs = parseOptionalTimestamp(parsedRaw?.created_at ?? parsedRaw?.timestamp) ?? file.mtimeMs;

        const acc = sessionsMap.get(convId) ?? {
          sessionId: convId,
          provider: agEv?.provider || "antigravity",
          repo: sidecarMeta?.repo || "",
          branch: sidecarMeta?.branch || "",
          status: "running" as const,
          minTs: Number.POSITIVE_INFINITY,
          maxTs: 0,
          tokens: emptyUsage(),
          seenRequestIds: new Set<string>(),
        };

        if (explicitTs < acc.minTs) acc.minTs = explicitTs;
        if (explicitTs > acc.maxTs) acc.maxTs = explicitTs;

        if (agEv) {
          if (!acc.seenRequestIds.has(agEv.requestId)) {
            acc.seenRequestIds.add(agEv.requestId);
            acc.tokens.input += agEv.tokens.input;
            acc.tokens.output += agEv.tokens.output;
            acc.tokens.cacheRead += agEv.tokens.cacheRead;
            acc.tokens.cacheCreate += agEv.tokens.cacheCreate;
          }
          acc.provider = agEv.provider || acc.provider;
          if (agEv.status === "ERROR") acc.status = "error";
          else if (agEv.status === "DONE" && acc.status !== "error") acc.status = "done";

          if (agEv.quotaSignal) {
            const poolId = sanitizeIdentifier(agEv.quotaSignal.pool, "pool", "antigravity-default");
            if (!seenPools.has(poolId)) {
              seenPools.add(poolId);
              tracker.registerPool({
                poolId,
                provider: agEv.provider || "antigravity",
                tier: inferDefaultTier(poolId, agEv.provider || "antigravity"),
                windowMs: 0,
              });
            }
            tracker.recordObservation({
              poolId,
              timestamp: agEv.timestamp,
              remainingPct: agEv.quotaSignal.remainingPct,
              exhausted: agEv.quotaSignal.status === "exhausted",
            });
          }
        }
        sessionsMap.set(convId, acc);
        continue;
      }

      // Standard Claude Code / Swarm JSONL
      const line = parseJsonlLine(raw);
      if (!line) continue;
      const rec = line as unknown as Record<string, unknown>;
      const isClaudeSessionLine =
        (line.type === "user" || line.type === "assistant" || line.type === "progress" || line.type === "system") &&
        typeof line.message === "object" &&
        line.message !== null;
      const explicitSessionId = typeof line.sessionId === "string" ? line.sessionId.trim() : "";

      if (!isClaudeSessionLine && !explicitSessionId) {
        continue;
      }

      const sessionId = inferSessionId(file, explicitSessionId);
      const ts = parseOptionalTimestamp(line.timestamp ?? rec.created_at) ?? file.mtimeMs;
      const acc = sessionsMap.get(sessionId) ?? {
        sessionId,
        provider: "claude",
        repo: "",
        branch: "",
        status: "running" as const,
        minTs: Number.POSITIVE_INFINITY,
        maxTs: 0,
        tokens: emptyUsage(),
        seenRequestIds: new Set<string>(),
      };

      if (ts < acc.minTs) acc.minTs = ts;
      if (ts > acc.maxTs) acc.maxTs = ts;

      const repoCandidate = extractSafeRepoName(rec.cwd ?? rec.repo ?? rec.project, parentDirName);
      if (repoCandidate && !acc.repo) acc.repo = repoCandidate;

      const branchCandidate = sanitizeRowString(rec.gitBranch ?? rec.branch);
      if (branchCandidate) acc.branch = branchCandidate;

      if (line.message?.model) {
        acc.provider = inferProviderName(line.message.model, typeof rec.provider === "string" ? rec.provider : "");
      } else if (typeof rec.provider === "string" && rec.provider.trim()) {
        acc.provider = sanitizeRowString(rec.provider).toLowerCase() || acc.provider;
      }

      const tokenDelta = extractTokens(line, acc.seenRequestIds);
      if (tokenDelta) {
        acc.tokens.input += tokenDelta.input;
        acc.tokens.output += tokenDelta.output;
        acc.tokens.cacheRead += tokenDelta.cacheRead;
        acc.tokens.cacheCreate += tokenDelta.cacheCreate;
      }

      const rawStatus = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
      if (rawStatus === "error" || rec.isError === true) {
        acc.status = "error";
      } else if (
        line.message?.stop_reason === "end_turn" ||
        rawStatus === "done" ||
        rawStatus === "completed"
      ) {
        acc.status = "done";
      } else if (rawStatus === "idle") {
        acc.status = "idle";
      } else if (line.type === "user") {
        acc.status = "running";
      }

      sessionsMap.set(sessionId, acc);
    }
  }

  // Populate QuotaPoolTracker from ingested telemetry events
  for (const ev of ingestor.getEvents()) {
    const poolId = sanitizeIdentifier(ev.quotaPool, "pool", "default");
    if (!seenPools.has(poolId)) {
      seenPools.add(poolId);
      tracker.registerPool({
        poolId,
        provider: sanitizeRowString(ev.provider) || "unknown",
        tier: inferDefaultTier(poolId, ev.provider),
        windowMs: 0,
      });
    }
    tracker.recordUsage(poolId, {
      tokens: ev.tokens,
      costUsd: ev.costUsd,
      requests: 1,
      timestamp: ev.timestamp,
    });
  }

  // Build deterministic session rows
  const sessions: SessionRow[] = Array.from(sessionsMap.values())
    .map((acc) => {
      const startMs = Number.isFinite(acc.minTs) ? acc.minTs : nowMs;
      const endMs = acc.maxTs > 0 ? acc.maxTs : startMs;
      return {
        sessionId: acc.sessionId,
        provider: acc.provider,
        repo: acc.repo,
        branch: acc.branch,
        status: acc.status,
        startedAt: new Date(startMs).toISOString(),
        lastActivityAt: new Date(endMs).toISOString(),
        tokensIn: acc.tokens.input,
        tokensOut: acc.tokens.output,
        cacheReadShare: computeCacheReadShare(acc.tokens),
      };
    })
    .sort((a, b) => {
      const timeDiff = b.lastActivityAt.localeCompare(a.lastActivityAt);
      return timeDiff !== 0 ? timeDiff : a.sessionId.localeCompare(b.sessionId);
    });

  // Build deterministic quota rows from QuotaPoolTracker
  const quota: QuotaRow[] = tracker
    .getAllHeadroom(nowMs)
    .map((hr) => ({
      poolId: sanitizeIdentifier(hr.poolId, "pool", "default"),
      provider: sanitizeRowString(hr.provider) || "unknown",
      tier: hr.tier,
      usedShare: hr.utilizationRatio,
      headroom: hr.headroomRatio,
      status: hr.status,
      usedTokens: hr.usedTokens,
      usedUsd: hr.usedUsd,
    }))
    .sort((a, b) => {
      const hrDiff = a.headroom - b.headroom;
      return hrDiff !== 0 ? hrDiff : a.poolId.localeCompare(b.poolId);
    });

  // Build deterministic SwarmTelemetrySummary buckets by (day, lane)
  const grouped = new Map<string, { day: string; lane: string; events: SwarmTelemetryEvent[] }>();
  for (const ev of ingestor.getEvents()) {
    const day = new Date(ev.timestamp).toISOString().slice(0, 10);
    const lane = determineLane(ev);
    const bucketKey = `${day}::${lane}`;
    const existing = grouped.get(bucketKey);
    if (existing) existing.events.push(ev);
    else grouped.set(bucketKey, { day, lane, events: [ev] });
  }

  const costBuckets: CostBucketRow[] = [];
  for (const [bucketKey, group] of grouped.entries()) {
    const bucketIngestor = new SwarmTelemetryIngestor();
    for (const ev of group.events) {
      bucketIngestor.ingestEvent(ev);
    }
    const summary = bucketIngestor.getSummary();
    costBuckets.push({
      bucketKey,
      day: group.day,
      lane: group.lane,
      events: summary.totalEvents,
      tokensIn: summary.tokens.input,
      tokensOut: summary.tokens.output,
      cacheReadTokens: summary.tokens.cacheRead,
      cacheHitRatio: round4(summary.kvCache.kvCacheHitRatio),
      costUsd: summary.totalCostUsd,
      cacheSavingsUsd: roundUsd(summary.kvCache.cacheSavingsUsd),
    });
  }
  costBuckets.sort((a, b) => {
    const dayDiff = b.day.localeCompare(a.day);
    if (dayDiff !== 0) return dayDiff;
    return a.lane.localeCompare(b.lane);
  });

  return {
    sessions,
    quota,
    costBuckets,
    sourceRefs,
    warnings,
  };
}
