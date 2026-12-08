# claude-monitor handoff queue

Work items for `fkalinski/claude-monitor` routed from the ecosystem kit (`fkalinski/fkalinski-ecosystem-kit`). Tag format: `docs/handoff-pack/TASK-FORMAT.md`.

## Rules for every item

- Failing test first, in the same PR.
- Decisions: run `node scripts/ecosystem-coord.mjs recall --repo claude-monitor --terms "<words>"` in a kit checkout first; write `prior: <id>` in the PR.

## Items

### claude-monitor.gui.sessions-feed <!-- handoff: {"id":"claude-monitor.gui.sessions-feed","title":"src/feed/ and feed --stdio subcommand implementing feed-provider@1 over the kernel (monitor.sessions, monitor.quota, monitor.cost)","status":"open","rank":2,"requires":["kit-swarm:claude-monitor.align.kernel-js-export","kit-swarm:kit.gui.feed-contract"],"harness":"CX","model":"Sol high","decisions":["ecosystem:orchestrator-web-gui-on-cm4-pluggable-runtime"],"tests":"test/feed.test.ts: kit createFeedConformanceSuite() passes over fixture JSONL; growing session file bumps rev and emits one changed line; no prompt/message text or /home/ path; feed --stdio answers descriptor in plain Node without tsx"} -->

- **Requires.** `claude-monitor.align.kernel-js-export`; kit `kit.gui.feed-contract`.
- **Do.** `src/feed/` and a `feed --stdio` subcommand implementing `feed-provider@1` over the kernel,
  with no Ink or React import: sources `monitor.sessions` (one row per session: provider, repo,
  branch, status, started, last activity, tokens in and out, cache read share), `monitor.quota` (one
  row per pool from `QuotaPoolTracker`: tier, used share, headroom, status) and `monitor.cost` (paged;
  `SwarmTelemetrySummary` buckets by lane and day). Read-only: no commands.
- **Tests first** (`test/feed.test.ts`): the kit's `createFeedConformanceSuite()` (linked, not copied)
  passes on the provider over fixture JSONL; a session file that grows between two reads changes
  `rev` and emits one `changed` line; rows carry no prompt or message text and no home path (a planted
  `/home/` string in a fixture fails); `feed --stdio` answers `descriptor` in a plain Node process
  with no `tsx`.
- **Must not.** Re-derive worktrees (the kit's `kit.swarm.worktrees` source owns them); send
  transcript content.
