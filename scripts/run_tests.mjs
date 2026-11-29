#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TSX_BIN = join(ROOT, 'node_modules', '.bin', 'tsx');

function collectTestFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

const suites = [
  { name: 'shared', dir: join(ROOT, 'packages', 'shared', 'tests'), tsconfig: null },
  { name: 'server', dir: join(ROOT, 'apps', 'server', 'tests'), tsconfig: null },
  { name: 'web', dir: join(ROOT, 'apps', 'web', 'tests'), tsconfig: join(ROOT, 'apps', 'web', 'tsconfig.json') },
];

const startedAt = Date.now();
for (const suite of suites) {
  const files = collectTestFiles(suite.dir);
  if (files.length === 0) continue;

  const env = { ...process.env };
  if (suite.tsconfig) {
    env.TSX_TSCONFIG_PATH = suite.tsconfig;
  } else {
    delete env.TSX_TSCONFIG_PATH;
  }

  console.log(`\n=== Running ${suite.name} tests (${files.length} file${files.length === 1 ? '' : 's'}) ===`);
  const res = spawnSync(TSX_BIN, ['--test', ...files], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  });

  if (res.error) {
    console.error(`[tests] Failed to execute tsx for ${suite.name}:`, res.error);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

console.log(`\nAll test suites passed in ${Date.now() - startedAt}ms.`);
