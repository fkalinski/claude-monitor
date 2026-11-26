import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ProviderDiscoverySpi } from '../src/kernel/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const KERNEL_DIR_FILES = fs
  .readdirSync(path.join(ROOT, 'src/kernel'))
  .filter((f) => f.endsWith('.ts'))
  .sort()
  .map((f) => `src/kernel/${f}`);

const KERNEL_FILES = [
  ...KERNEL_DIR_FILES,
  'src/types.ts',
  'src/pricing.ts',
  'src/parser.ts',
  'src/scanner.ts',
  'src/history.ts',
  'src/team-reader.ts',
];

describe('claude-monitor Ring-0 telemetry kernel (FB-CMON-001)', () => {
  it('contains zero React, Ink, or Box/CM3/CM4 runtime imports and zero hardcoded home paths across all kernel modules', () => {
    const homePrefixRe = new RegExp(['', 'Users', ''].join('/'));
    for (const rel of KERNEL_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /from\s+['"](?:react|ink|@inkjs|fullscreen-ink|@box\/|@cm3\/|@core\/|@platform\/)/,
        `Unexpected UI/platform import in Ring-0 kernel file ${rel}`,
      );
      assert.doesNotMatch(
        src,
        homePrefixRe,
        `Unexpected hardcoded home path in Ring-0 kernel file ${rel}`,
      );
    }
  });

  it('compiles ./kernel to dist/kernel/index.js cleanly in pure Node without React/Ink', async () => {
    execFileSync(path.join(ROOT, 'node_modules/.bin/tsc'), [], { cwd: ROOT, stdio: 'pipe' });
    const mod = await import(path.join(ROOT, 'dist/kernel/index.js'));
    assert.equal(typeof mod.getPricing, 'function');
    assert.equal(typeof mod.parseJsonlLine, 'function');
    assert.equal(typeof mod.listHistorySessions, 'function');

    const dummySpi: ProviderDiscoverySpi = {
      id: 'synthetic-provider',
      async discoverSessionFiles() {
        return [];
      },
    };
    assert.equal(dummySpi.id, 'synthetic-provider');
    assert.deepEqual(await dummySpi.discoverSessionFiles(), []);
  });
});
