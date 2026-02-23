import * as fs from "node:fs";

export type LineCallback = (agentId: string, line: string) => void;

interface FileState {
  path: string;
  byteOffset: number;
  lineBuffer: string;
  watcher: fs.FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

export class FileWatcher {
  private files = new Map<string, FileState>();
  private callback: LineCallback;
  private pollInterval: ReturnType<typeof setInterval> | null = null;

  constructor(callback: LineCallback) {
    this.callback = callback;
    // Polling fallback every 2s
    this.pollInterval = setInterval(() => this.pollAll(), 2000);
  }

  watch(agentId: string, filePath: string): void {
    if (this.files.has(agentId)) return;

    const state: FileState = {
      path: filePath,
      byteOffset: 0,
      lineBuffer: "",
      watcher: null,
      debounceTimer: null,
    };

    // Read existing content first
    this.readNewData(agentId, state);

    // Then watch for changes
    try {
      state.watcher = fs.watch(filePath, () => {
        this.debouncedRead(agentId, state);
      });
    } catch {
      // File might not be watchable, polling fallback handles it
    }

    this.files.set(agentId, state);
  }

  unwatch(agentId: string): void {
    const state = this.files.get(agentId);
    if (!state) return;
    if (state.watcher) {
      try {
        state.watcher.close();
      } catch {
        // ignore
      }
    }
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    this.files.delete(agentId);
  }

  destroy(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);
    for (const [id] of this.files) {
      this.unwatch(id);
    }
  }

  private debouncedRead(agentId: string, state: FileState): void {
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      this.readNewData(agentId, state);
    }, 100);
  }

  private readNewData(agentId: string, state: FileState): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(state.path);
    } catch {
      // File gone - agent likely completed
      return;
    }

    if (stat.size <= state.byteOffset) return;

    const fd = fs.openSync(state.path, "r");
    try {
      const bytesToRead = stat.size - state.byteOffset;
      const buffer = Buffer.alloc(bytesToRead);
      fs.readSync(fd, buffer, 0, bytesToRead, state.byteOffset);
      state.byteOffset = stat.size;

      const chunk = state.lineBuffer + buffer.toString("utf-8");
      const lines = chunk.split("\n");

      // Last element might be incomplete - buffer it
      state.lineBuffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          this.callback(agentId, trimmed);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  private pollAll(): void {
    for (const [agentId, state] of this.files) {
      this.readNewData(agentId, state);
    }
  }
}
