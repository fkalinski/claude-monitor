import React from "react";
import { withFullScreen } from "fullscreen-ink";
import { App } from "./components/App.js";
import {
  enableFlickerFreeRendering,
  disableFlickerFreeRendering,
} from "./flicker-free.js";

// Parse CLI args
const args = process.argv.slice(2);
let projectFilter: string | undefined;
let startInHistory = false;
let showAll = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--project" && args[i + 1]) {
    projectFilter = args[++i];
  } else if (arg === "--history") {
    startInHistory = true;
  } else if (arg === "--all") {
    showAll = true;
  } else if (arg === "--help") {
    console.log(`claude-monitor - Real-time Claude Code Agent Dashboard

Usage: npx tsx src/index.tsx [options]

Options:
  --project <name>  Filter to agents from a specific project
  --history         Start in history browsing mode
  --all             Show completed agents
  --help            Show this help message

Keys:
  q          Quit
  h          Toggle history view
  Enter      Show/hide agent details
  Esc        Close details / back to live view
  Up/Down    Navigate agents
  s          Cycle sort (time/tokens/activity)
  c          Toggle completed agents visibility
`);
    process.exit(0);
  }
}

function handleExit() {
  process.exit(0);
}

// Patch stdout before Ink starts rendering to prevent erase-then-redraw flicker
enableFlickerFreeRendering();

const { start, waitUntilExit } = withFullScreen(
  <App
    projectFilter={projectFilter}
    startInHistory={startInHistory}
    showAll={showAll}
    onExit={handleExit}
  />
);

start()
  .then(() => waitUntilExit())
  .finally(() => disableFlickerFreeRendering());
