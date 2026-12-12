import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function resolveGitCommonParent(repoRoot) {
  try {
    const commonDir = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!commonDir) return null;
    const absCommon = resolve(repoRoot, commonDir);
    return dirname(dirname(absCommon));
  } catch {
    return null;
  }
}

export function resolveArchspecBin() {
  if (process.env.ARCHSPEC_BIN && existsSync(process.env.ARCHSPEC_BIN)) {
    return resolve(process.env.ARCHSPEC_BIN);
  }
  if (process.env.ARCHSPEC_ROOT) {
    const fromRoot = resolve(process.env.ARCHSPEC_ROOT, 'packages/archspec-core/bin/archspec.mjs');
    if (existsSync(fromRoot)) return fromRoot;
  }
  const commonParent = resolveGitCommonParent(ROOT);
  const candidates = [
    resolve(ROOT, 'node_modules/@archspec/core/bin/archspec.mjs'),
    resolve(ROOT, '../archspec-pi-harness/packages/archspec-core/bin/archspec.mjs'),
    resolve(ROOT, '../../archspec-pi-harness/packages/archspec-core/bin/archspec.mjs'),
    ...(commonParent
      ? [resolve(commonParent, 'archspec-pi-harness/packages/archspec-core/bin/archspec.mjs')]
      : []),
    resolve(os.homedir(), 'dev/fkalinski/archspec-pi-harness/packages/archspec-core/bin/archspec.mjs'),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function runArchspec(bin, args) {
  return execFileSync(process.execPath, [bin, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function main() {
  const bin = resolveArchspecBin();
  if (!bin) {
    console.error('[archspec:check] ArchSpec CLI not found; set ARCHSPEC_BIN or ARCHSPEC_ROOT.');
    process.exit(1);
  }

  const specPath = resolve(ROOT, 'architecture/claude-monitor.archspec.mjs');
  const irPath = resolve(ROOT, '.archspec/ir.json');

  const auditRaw = runArchspec(bin, ['audit', '.', '--spec', specPath, '--json']);
  const audit = JSON.parse(auditRaw);
  if (!audit.ok || (audit.summary?.errors ?? 0) > 0) {
    console.error('[archspec:check] ArchSpec audit failed:', JSON.stringify(audit, null, 2));
    process.exit(1);
  }

  if (existsSync(irPath)) {
    runArchspec(bin, ['validate-spec', '--spec', irPath, '--repo', '.']);
    const cacheDir = resolve(ROOT, '.archspec-cache');
    mkdirSync(cacheDir, { recursive: true });
    const scanFile = join(cacheDir, `scan-${process.pid}.json`);
    try {
      runArchspec(bin, ['scan', '.', '--spec', irPath, '--out', scanFile]);
      runArchspec(bin, ['coverage', '--spec', irPath, '--scan', scanFile]);
      runArchspec(bin, ['ratchet', '--spec', irPath, '--scan', scanFile, '--repo', '.']);
    } finally {
      rmSync(scanFile, { force: true });
    }
  }

  console.log(
    `[archspec:check] PASSED (errors=${audit.summary?.errors ?? 0}, warnings=${audit.summary?.warnings ?? 0}).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
