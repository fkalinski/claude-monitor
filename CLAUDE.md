# claude-monitor

Real-time TUI dashboard for monitoring Claude Code subagents.

## Running

```bash
# Start monitoring (live mode)
npx tsx src/index.tsx

# Filter by project
npx tsx src/index.tsx --project myproject

# Start in history browser
npx tsx src/index.tsx --history

# Show completed agents too
npx tsx src/index.tsx --all
```

Or use npm scripts:
- `npm start` — run the dashboard
- `npm run dev` — watch mode (auto-restart on changes)
- `npm run typecheck` — type-check without emitting

## Architecture

- **Ink 5 + React 18** TUI rendered in the terminal via `fullscreen-ink`
- **Reducer-based state** (`useReducer`) — all state mutations go through `appReducer` in `store.ts`
- **JSONL parsing** — Claude Code agents write output to JSONL files in `/private/tmp/claude-<uid>/`; we tail those files incrementally
- **ESM only** — `"type": "module"` in package.json, `NodeNext` module resolution

## File Structure

```
src/
├── index.tsx          # Entry point, CLI arg parsing, fullscreen setup
├── types.ts           # All TypeScript interfaces (AgentState, AppState, JsonlLine, etc.)
├── store.ts           # Reducer, state helpers (processLine, getSortedAgentList)
├── scanner.ts         # Discovers agent directories, watches for new agents
├── watcher.ts         # FileWatcher class — tails JSONL files by byte offset
├── parser.ts          # Parses JSONL lines, extracts tokens/tools/activity
├── history.ts         # Loads historical sessions from ~/.claude/projects/
└── components/
    ├── App.tsx            # Root component, keyboard handling, layout
    ├── Header.tsx         # Top status bar (agent counts, tokens, mode)
    ├── Footer.tsx         # Bottom bar (keyboard shortcuts)
    ├── AgentList.tsx      # Scrollable agent list with selection
    ├── AgentRow.tsx       # 2-line agent display (status, task, activity)
    ├── DetailPanel.tsx    # Right-side detail view (tokens, timeline)
    └── HistoryBrowser.tsx # Browse/load past sessions
```

## Conventions

- Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`)
- No default exports — use named exports
- Immutable state updates in the reducer (spread, new Map)
- Keep component files focused on rendering; logic belongs in store/parser/scanner
- 50-event limit per agent to bound memory
