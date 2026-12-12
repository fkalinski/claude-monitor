import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HOME_PATH_RE =
  /(?:file:\/\/\/?)?(?:[A-Za-z]:[\\/]Users[\\/][^\s"'`,)}\]]*|\/(?:home|Users)\/[^\s"'`\\,)}\]]*|\/root(?:\/[^\s"'`\\,)}\]]*)?)|~[\\/][^\s"'`,)}\]]*/gi;
const ENCODED_HOME_DIR_RE = /^-(?:home|Users|root)-[^-]+-(?:(?:dev|code|projects|src|repos|work)-)?(.+)$/i;
const ENCODED_HOME_PREFIX_RE = /^-(?:home|Users|root)(?:-|$)/i;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("canonicalJson does not allow non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      items.push(item === undefined ? "null" : canonicalJson(item));
    }
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
  }
  throw new TypeError(`canonicalJson unsupported value type: ${typeof value}`);
}

export function computeFeedRev(rows: readonly Record<string, unknown>[]): string {
  if (!Array.isArray(rows)) {
    throw new TypeError("computeFeedRev expects an array of rows");
  }
  const hex = crypto.createHash("sha256").update(canonicalJson(rows), "utf8").digest("hex");
  return `sha256:${hex}`;
}

export function sanitizeRowString(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(HOME_PATH_RE, "").replace(/^[-/:]+|[-/:]+$/g, "").trim();
}

export function redactToStableId(raw: string, prefix = "redacted"): string {
  const hash = crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
  return `${prefix}-${hash}`;
}

export function sanitizeIdentifier(
  raw: unknown,
  prefix: string,
  emptyFallback = ""
): string {
  if (typeof raw !== "string") return emptyFallback;
  const trimmed = raw.trim();
  if (!trimmed) return emptyFallback;
  const clean = sanitizeRowString(trimmed);
  if (clean) return clean;
  return redactToStableId(trimmed, prefix);
}

export function isEncodedHomeDir(segment: string): boolean {
  return ENCODED_HOME_PREFIX_RE.test(segment);
}

export function extractSafeRepoName(cwdRaw: unknown, encodedDirName?: string): string {
  if (typeof cwdRaw === "string" && cwdRaw.trim()) {
    const normalized = cwdRaw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    // Avoid returning a bare username when cwd is literally /home/<user>, /Users/<user>, /root, or ~
    if (/^(?:~|(?:file:\/\/\/?)?(?:\/(?:home|Users)\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+))$/i.test(normalized)) {
      return "";
    }
    const base = path.posix.basename(normalized);
    if (base && base !== "/" && base !== "." && base !== "~") {
      return sanitizeRowString(base);
    }
  }
  if (encodedDirName) {
    const m = encodedDirName.match(ENCODED_HOME_DIR_RE);
    if (m?.[1]) {
      const parts = m[1].split("-").filter(Boolean);
      const tail = parts.length >= 2 ? parts.slice(-1)[0]! : m[1];
      return sanitizeRowString(tail);
    }
    if (isEncodedHomeDir(encodedDirName)) {
      return "";
    }
    return sanitizeRowString(encodedDirName);
  }
  return "";
}

export function isLexicallyInsideRoots(candidatePath: string, roots: readonly string[]): boolean {
  if (!Array.isArray(roots) || roots.length === 0) return false;
  if (typeof candidatePath !== "string" || !candidatePath) return false;
  const targetAbs = path.resolve(candidatePath);
  return roots.some((root) => {
    if (typeof root !== "string" || !root) return false;
    const rootAbs = path.resolve(root);
    const rel = path.relative(rootAbs, targetAbs);
    return rel === "" || (!/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel));
  });
}

export function resolveExistingRealpath(
  p: string,
  realpathFn: (target: string) => string = fs.realpathSync
): string {
  const abs = path.resolve(p);
  try {
    return realpathFn(abs);
  } catch {
    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(realpathFn(cur), ...parts);
      } catch {
        // Keep walking up until an existing ancestor is found
      }
    }
  }
}

export function isPathInsideRoots(
  candidatePath: string,
  roots: readonly string[],
  realpathFn: (p: string) => string = fs.realpathSync
): boolean {
  if (!Array.isArray(roots) || roots.length === 0) return false;
  if (typeof candidatePath !== "string" || !candidatePath) return false;
  const targetReal = resolveExistingRealpath(candidatePath, realpathFn);
  return roots.some((root) => {
    if (typeof root !== "string" || !root) return false;
    const rootReal = resolveExistingRealpath(root, realpathFn);
    const rel = path.relative(rootReal, targetReal);
    return rel === "" || (!/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel));
  });
}

export function confineRequestedRoots(
  requested: readonly unknown[] | undefined,
  allowedRoots: readonly string[],
  realpathFn: (p: string) => string = fs.realpathSync
): string[] {
  const realAllowed = allowedRoots
    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    .map((r) => resolveExistingRealpath(r, realpathFn));

  if (!requested || requested.length === 0) {
    return [...new Set(realAllowed)];
  }

  const confined: string[] = [];
  for (const item of requested) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error("Requested ctx.roots must contain non-empty path strings");
    }
    if (realAllowed.length === 0 || !isPathInsideRoots(item, realAllowed, realpathFn)) {
      throw new Error(`Requested root (${redactToStableId(item, "root")}) is outside configured roots`);
    }
    confined.push(resolveExistingRealpath(item, realpathFn));
  }
  return [...new Set(confined)];
}

export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
