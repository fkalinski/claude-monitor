import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HOME_PATH_RE = /(?:file:\/\/)?\/(?:home|Users)\/[^\s"'`\\,)}\]]*/gi;
const ENCODED_HOME_DIR_RE = /^-(?:home|Users)-[^-]+-(?:(?:dev|code|projects|src|repos|work)-)?(.+)$/i;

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

export function extractSafeRepoName(cwdRaw: unknown, encodedDirName?: string): string {
  if (typeof cwdRaw === "string" && cwdRaw.trim()) {
    const normalized = cwdRaw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    // Avoid returning a bare username when cwd is literally /home/<user> or /Users/<user>
    if (/^\/(?:home|Users)\/[^/]+$/i.test(normalized)) {
      return "";
    }
    const base = path.posix.basename(normalized);
    if (base && base !== "/" && base !== ".") {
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

export function isPathInsideRoots(
  candidatePath: string,
  roots: readonly string[],
  realpathFn: (p: string) => string = fs.realpathSync
): boolean {
  if (!isLexicallyInsideRoots(candidatePath, roots)) return false;
  let targetReal: string;
  try {
    targetReal = realpathFn(candidatePath);
  } catch {
    targetReal = path.resolve(candidatePath);
  }
  return roots.some((root) => {
    if (typeof root !== "string" || !root) return false;
    let rootReal: string;
    try {
      rootReal = realpathFn(root);
    } catch {
      rootReal = path.resolve(root);
    }
    const rel = path.relative(rootReal, targetReal);
    return rel === "" || (!/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel));
  });
}

export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
