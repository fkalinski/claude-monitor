import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function ensureBuiltDist(): void {
  const kernelJs = path.join(ROOT, 'dist', 'kernel', 'index.js');
  const kernelDts = path.join(ROOT, 'dist', 'kernel', 'index.d.ts');
  if (!fs.existsSync(kernelJs) || !fs.existsSync(kernelDts)) {
    execFileSync(path.join(ROOT, 'node_modules/.bin/tsc'), [], { cwd: ROOT, stdio: 'pipe' });
  }
}

function collectRelativeImports(entryFile: string): Set<string> {
  const visited = new Set<string>();
  const specifiers = new Set<string>();
  const stack = [path.resolve(entryFile)];
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

  while (stack.length > 0) {
    const file = stack.pop()!;
    if (visited.has(file) || !fs.existsSync(file)) continue;
    visited.add(file);

    const code = fs.readFileSync(file, 'utf8');
    for (const match of code.matchAll(importRe)) {
      const spec = match[1] ?? match[2] ?? '';
      if (!spec) continue;
      specifiers.add(spec);
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec);
        if (fs.existsSync(target)) {
          stack.push(target);
        }
      }
    }
  }

  return specifiers;
}

describe('claude-monitor ./kernel JS + .d.ts package export & consumer smoke tests', () => {
  it('exports ./kernel as built JS + .d.ts in package.json and includes dist/ in npm pack', () => {
    ensureBuiltDist();

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, unknown>;
      files?: string[];
    };
    const kernelExport = pkg.exports['./kernel'] as { types?: string; default?: string };
    assert.equal(typeof kernelExport, 'object');
    assert.equal(kernelExport.types, './dist/kernel/index.d.ts');
    assert.equal(kernelExport.default, './dist/kernel/index.js');
    assert.ok(fs.existsSync(path.join(ROOT, kernelExport.types!)));
    assert.ok(fs.existsSync(path.join(ROOT, kernelExport.default!)));

    const packedRaw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const packed = JSON.parse(packedRaw) as Array<{ files: Array<{ path: string }> }>;
    const packedPaths = new Set(packed[0]!.files.map((f) => f.path));
    assert.ok(packedPaths.has('dist/kernel/index.js'), 'npm pack must include dist/kernel/index.js');
    assert.ok(packedPaths.has('dist/kernel/index.d.ts'), 'npm pack must include dist/kernel/index.d.ts');
  });

  it('has 0 Ink, React, TTY, flicker-free, or components/ imports across the compiled ./kernel closure', () => {
    ensureBuiltDist();

    const jsSpecifiers = collectRelativeImports(path.join(ROOT, 'dist', 'kernel', 'index.js'));
    const dtsSpecifiers = collectRelativeImports(path.join(ROOT, 'dist', 'kernel', 'index.d.ts'));

    for (const spec of [...jsSpecifiers, ...dtsSpecifiers]) {
      assert.doesNotMatch(
        spec,
        /^(?:react|react-dom|ink|@inkjs\/|fullscreen-ink|ink-testing-library|node:tty|tty)$/,
        `Unexpected UI/TTY package specifier in ./kernel closure: ${spec}`,
      );
      assert.doesNotMatch(
        spec,
        /(?:^|\/)(?:components\/|flicker-free(?:\.[jt]s)?$|store(?:\.[jt]s)?$|watcher(?:\.[jt]s)?$|index\.tsx?$)/,
        `Unexpected TUI module import in ./kernel closure: ${spec}`,
      );
    }
  });

  it('supports tsc typecheck and plain Node runtime import("claude-monitor/kernel") in an isolated consumer with 0 UI deps', (t) => {
    ensureBuiltDist();

    const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmon-kernel-consumer-'));
    t.after(() => fs.rmSync(consumerDir, { recursive: true, force: true }));

    // Isolated installed package copy containing ONLY package.json + dist/ (no react/ink/tsx/node_modules)
    const installedPkgDir = path.join(consumerDir, 'node_modules', 'claude-monitor');
    fs.mkdirSync(installedPkgDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(installedPkgDir, 'package.json'));
    fs.cpSync(path.join(ROOT, 'dist'), path.join(installedPkgDir, 'dist'), { recursive: true });

    // Only @types/node is linked for TS consumer compilation (explicitly NO @types/react or ink)
    const typesDir = path.join(consumerDir, 'node_modules', '@types');
    fs.mkdirSync(typesDir, { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules', '@types', 'node'), path.join(typesDir, 'node'), 'junction');

    // Fixture Antigravity brain directory for ProviderDiscoverySpi runtime check
    const brainDir = path.join(consumerDir, 'fixture-brain');
    const logsDir = path.join(brainDir, 'conv-smoke', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        request_id: 'smoke-req-1',
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-07T10:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 200,
      }) + '\n',
      'utf8',
    );

    fs.writeFileSync(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'cmon-kernel-consumer-smoke', private: true, type: 'module' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(consumerDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'nodenext',
            moduleResolution: 'nodenext',
            strict: true,
            noEmit: true,
            types: ['node'],
            skipLibCheck: false,
          },
          include: ['consumer.ts'],
        },
        null,
        2,
      ),
      'utf8',
    );

    fs.writeFileSync(
      path.join(consumerDir, 'consumer.ts'),
      `import {
  createAntigravityProvider,
  SwarmTelemetryIngestor,
  QuotaPoolTracker,
  getPricing,
  parseJsonlLine,
  type ProviderDiscoverySpi,
} from 'claude-monitor/kernel';

export async function runSmoke(baseDir: string) {
  const provider: ProviderDiscoverySpi = createAntigravityProvider({ baseDir });
  const files = await provider.discoverSessionFiles();
  const events = provider.parseTokenEvents ? await provider.parseTokenEvents(files[0]!) : [];
  const ingestor = new SwarmTelemetryIngestor();
  const tracker = new QuotaPoolTracker([]);
  const pricing = getPricing('claude-sonnet-4');
  const line = parseJsonlLine('{"type":"assistant"}');
  return { id: provider.id, files, events, ingestor, tracker, pricing, line };
}
`,
      'utf8',
    );

    const tscRes = spawnSync(
      process.execPath,
      [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--noEmit'],
      { cwd: consumerDir, encoding: 'utf8' },
    );
    assert.equal(
      tscRes.status,
      0,
      `Consumer tsc --noEmit failed:\n${tscRes.stdout}\n${tscRes.stderr}`,
    );

    fs.writeFileSync(
      path.join(consumerDir, 'consumer.mjs'),
      `import assert from 'node:assert/strict';

const kernel = await import('claude-monitor/kernel');
assert.equal(typeof kernel.createAntigravityProvider, 'function');
assert.equal(typeof kernel.SwarmTelemetryIngestor, 'function');
assert.equal(typeof kernel.QuotaPoolTracker, 'function');
assert.equal(typeof kernel.getPricing, 'function');
assert.equal(typeof kernel.parseJsonlLine, 'function');
assert.equal(typeof kernel.scanForAgents, 'function');
assert.equal(typeof kernel.listHistorySessions, 'function');
assert.equal(typeof kernel.loadTeamData, 'function');

const provider = kernel.createAntigravityProvider({ baseDir: process.argv[2] });
assert.equal(provider.id, 'antigravity');
assert.equal(typeof provider.discoverSessionFiles, 'function');
assert.equal(typeof provider.parseTokenEvents, 'function');

const files = await provider.discoverSessionFiles();
assert.equal(files.length, 1);
const events = await provider.parseTokenEvents(files[0]);
assert.equal(events.length, 1);
assert.equal(events[0].model, 'gemini-4-neon-high');

const loaded = process.moduleLoadList.join('\\n');
assert.doesNotMatch(loaded, /\\b(?:ink|react|fullscreen-ink|flicker-free|node:tty)\\b/);
console.log(JSON.stringify({ providerId: provider.id, files: files.length, events: events.length }));
`,
      'utf8',
    );

    // Plain Node execution (no tsx, no --experimental-strip-types)
    const nodeRes = spawnSync(process.execPath, ['consumer.mjs', brainDir], {
      cwd: consumerDir,
      encoding: 'utf8',
    });
    assert.equal(
      nodeRes.status,
      0,
      `Plain Node consumer import failed:\n${nodeRes.stdout}\n${nodeRes.stderr}`,
    );
    const parsed = JSON.parse(nodeRes.stdout.trim()) as { providerId: string; files: number; events: number };
    assert.equal(parsed.providerId, 'antigravity');
    assert.equal(parsed.files, 1);
    assert.equal(parsed.events, 1);
  });
});
