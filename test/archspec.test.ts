import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import spec from '../architecture/claude-monitor.archspec.mjs';
import { resolveArchspecBin } from '../scripts/check-archspec.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const bin = resolveArchspecBin();
assert.ok(bin, 'Set ARCHSPEC_BIN or ARCHSPEC_ROOT to an ArchSpec harness checkout.');

const harnessRoot = path.resolve(path.dirname(fs.realpathSync(bin)), '../../..');
const { scanRepo } = (await import(
  pathToFileURL(path.join(harnessRoot, 'archspec-kit/scripts/scan-repo.mjs')).href
)) as {
  scanRepo: (opts: { repoRoot: string; spec: typeof spec }) => {
    parser: string;
    files: Array<{ path: string; scope: string }>;
  };
};
const { checkCoverage } = (await import(
  pathToFileURL(path.join(harnessRoot, 'archspec-kit/scripts/check-coverage.mjs')).href
)) as {
  checkCoverage: (opts: { spec: typeof spec; repoRoot: string; scan: unknown }) => {
    passed: boolean;
    unknown: string[];
    ambiguous: unknown[];
  };
};
const { evaluateScan } = (await import(
  pathToFileURL(path.join(harnessRoot, 'archspec-kit/scripts/evaluate-and-ratchet.mjs')).href
)) as {
  evaluateScan: (opts: { spec: typeof spec; scan: unknown; repoRoot: string; profile: string }) => {
    passed: boolean;
    violations: Array<{ policyId: string; fromFile: string; toTarget: string }>;
  };
};

function evaluateRepo(repoRoot: string) {
  const scan = scanRepo({ repoRoot, spec });
  assert.equal(scan.parser, 'typescript-ast', 'ArchSpec must use typescript-ast parser');
  assert.ok(scan.files.length > 0, 'ArchSpec scan must discover src/ files');
  const coverage = checkCoverage({ spec, repoRoot, scan });
  assert.ok(coverage.passed, `ArchSpec coverage failed: ${JSON.stringify(coverage, null, 2)}`);
  return evaluateScan({ spec, scan, repoRoot, profile: 'ci' });
}

describe('claude-monitor ArchSpec Ring-0 kernel boundary', () => {
  it('passes coverage and ratchet with 0 violations on repo HEAD', () => {
    const result = evaluateRepo(ROOT);
    assert.ok(result.passed, JSON.stringify(result, null, 2));
    assert.equal(result.violations.length, 0);
  });

  const probes: Array<{
    label: string;
    fromFile: string;
    snippet: string;
    policyId: string;
    toTarget: string;
  }> = [
    {
      label: "import 'ink' in src/kernel/otel.ts",
      fromFile: 'src/kernel/otel.ts',
      snippet: "import { Text } from 'ink';\nexport const _probeText = Text;",
      policyId: 'kernel-no-ui-packages',
      toTarget: 'ink',
    },
    {
      label: "import 'react' in src/scanner.ts",
      fromFile: 'src/scanner.ts',
      snippet: "import React from 'react';\nexport const _probeReact = React;",
      policyId: 'kernel-no-ui-packages',
      toTarget: 'react',
    },
    {
      label: "import '../components/App.js' in src/kernel/otel.ts",
      fromFile: 'src/kernel/otel.ts',
      snippet: "import { App } from '../components/App.js';\nexport const _probeApp = App;",
      policyId: 'kernel-inward-only',
      toTarget: 'src/components/App.tsx',
    },
    {
      label: "import 'node:tty' in src/kernel/index.ts",
      fromFile: 'src/kernel/index.ts',
      snippet: "import tty from 'node:tty';\nexport const _probeTty = tty;",
      policyId: 'kernel-no-ui-packages',
      toTarget: 'node:tty',
    },
    {
      label: "import '../flicker-free.js' in src/kernel/otel.ts",
      fromFile: 'src/kernel/otel.ts',
      snippet: "import { enableFlickerFreeRendering } from '../flicker-free.js';\nexport const _probeFf = enableFlickerFreeRendering;",
      policyId: 'kernel-inward-only',
      toTarget: 'src/flicker-free.ts',
    },
    {
      label: 'process.stdout access in src/kernel/otel.ts',
      fromFile: 'src/kernel/otel.ts',
      snippet: "export function _probeStdout(): void { process.stdout.write('probe'); }",
      policyId: 'kernel-no-tty-globals',
      toTarget: '',
    },
  ];

  for (const probe of probes) {
    it(`rejects planted violation: ${probe.label}`, (t) => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cmon-archspec-probe-'));
      t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
      fs.cpSync(path.join(ROOT, 'src'), path.join(tmpRoot, 'src'), { recursive: true });
      fs.appendFileSync(path.join(tmpRoot, probe.fromFile), `\n${probe.snippet}\n`, 'utf8');

      const result = evaluateRepo(tmpRoot);
      assert.equal(result.passed, false, `Expected probe violation for ${probe.label}`);
      assert.ok(
        result.violations.some(
          (v) =>
            v.policyId === probe.policyId &&
            v.fromFile === probe.fromFile &&
            v.toTarget === probe.toTarget,
        ),
        `Expected ${probe.policyId} on ${probe.fromFile} -> ${probe.toTarget}, got: ${JSON.stringify(result.violations, null, 2)}`,
      );
    });
  }
});
