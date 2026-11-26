import { useState, useEffect, useCallback } from "react";
import type { WorktreeInfo } from "../types.js";
import { discoverWorktrees } from "./worktreeManager.js";

export interface UseWorktreesOptions {
  cwd?: string;
  initialWorktrees?: WorktreeInfo[];
  disabled?: boolean;
}

export interface UseWorktreesReturn {
  worktrees: WorktreeInfo[];
  currentWorktree: WorktreeInfo | null;
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  getWorktreeByName: (name: string) => WorktreeInfo | undefined;
}

/**
 * React hook for discovering and tracking git worktrees in Ring-2 TUI components.
 * Harvested from `@modular-react/orchestrator` (`useWorktrees`).
 */
export function useWorktrees(options: UseWorktreesOptions = {}): UseWorktreesReturn {
  const { cwd, initialWorktrees, disabled = false } = options;
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>(() => initialWorktrees ?? []);
  const [isLoading, setIsLoading] = useState<boolean>(() => !disabled && !initialWorktrees);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (disabled) return;
    setIsLoading(true);
    setError(null);
    try {
      const discovered = await discoverWorktrees(cwd);
      setWorktrees(discovered);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to discover worktrees");
    } finally {
      setIsLoading(false);
    }
  }, [cwd, disabled]);

  useEffect(() => {
    if (initialWorktrees) {
      setWorktrees(initialWorktrees);
      setIsLoading(false);
      return;
    }
    if (!disabled) {
      void refresh();
    }
  }, [disabled, initialWorktrees, refresh]);

  const currentWorktree = worktrees.find((wt) => wt.isCurrent) ?? null;

  const getWorktreeByName = useCallback(
    (name: string) => worktrees.find((wt) => wt.name === name),
    [worktrees]
  );

  return {
    worktrees,
    currentWorktree,
    isLoading,
    error,
    refresh,
    getWorktreeByName,
  };
}
