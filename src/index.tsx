#!/usr/bin/env node

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args[0] === "feed") {
    const { runFeedCli } = await import("./feed/index.js");
    const exitCode = await runFeedCli(args.slice(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    });
    process.exitCode = exitCode;
    return;
  }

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
       claude-monitor feed --stdio [--root <dir> ...]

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

  const React = await import("react");
  const { withFullScreen } = await import("fullscreen-ink");
  const { App } = await import("./components/App.js");
  const { enableFlickerFreeRendering, disableFlickerFreeRendering } = await import(
    "./flicker-free.js"
  );

  function handleExit() {
    process.exit(0);
  }

  // Patch stdout before Ink starts rendering to prevent erase-then-redraw flicker
  enableFlickerFreeRendering();

  const { start, waitUntilExit } = withFullScreen(
    React.createElement(App, {
      projectFilter,
      startInHistory,
      showAll,
      onExit: handleExit,
    })
  );

  start()
    .then(() => waitUntilExit())
    .finally(() => disableFlickerFreeRendering());
}

void main();
