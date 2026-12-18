#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIR = join(REPO_ROOT, 'integrations', 'agy-plugin');
const DIST_DIR = join(REPO_ROOT, 'dist');

const pluginJson = JSON.parse(readFileSync(join(SOURCE_DIR, 'plugin.json'), 'utf8'));
const version = String(pluginJson.version || '0.1.0');
const outFile = join(DIST_DIR, `dsh-release-orchestrator-agy-v${version}.zip`);

mkdirSync(DIST_DIR, { recursive: true });
if (existsSync(outFile)) {
  rmSync(outFile, { force: true });
}

execFileSync('zip', ['-r', '-q', outFile, '.'], {
  cwd: SOURCE_DIR,
  stdio: 'inherit',
});

const zipBuf = readFileSync(outFile);
const sha256 = createHash('sha256').update(zipBuf).digest('hex');

process.stdout.write(
  `${JSON.stringify({ ok: true, zipPath: outFile, bytes: zipBuf.length, sha256 }, null, 2)}\n`,
);
