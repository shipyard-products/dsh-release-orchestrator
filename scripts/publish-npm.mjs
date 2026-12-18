#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH_ORDER = ['core', 'cli', 'mcp-server', 'dsh-plugin'];

const args = process.argv.slice(2);
let dryRun = false;
let otp = '';
let tag = 'latest';

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--otp' && args[i + 1]) {
    otp = args[++i];
  } else if (arg.startsWith('--otp=')) {
    otp = arg.slice(6);
  } else if (arg === '--tag' && args[i + 1]) {
    tag = args[++i];
  } else if (arg.startsWith('--tag=')) {
    tag = arg.slice(6);
  }
}

function run(cmd, cmdArgs, cwd = REPO_ROOT) {
  return execFileSync(cmd, cmdArgs, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

try {
  const whoami = run('npm', ['whoami']);
  process.stdout.write(`NPM authenticated as: ${whoami}\n`);
} catch (err) {
  process.stderr.write(
    'Error: NPM not authenticated. Run `npm login` or configure a Bypass-2FA Granular Access Token in ~/.npmrc.\n',
  );
  process.exit(1);
}

for (const dirName of PUBLISH_ORDER) {
  const pkgDir = join(REPO_ROOT, 'packages', dirName);
  const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const publishArgs = ['publish', '--access', 'public', '--tag', tag];
  if (dryRun) {
    publishArgs.push('--dry-run');
  }
  if (otp) {
    publishArgs.push('--otp', otp);
  }

  process.stdout.write(`\n==> Publishing ${pkgJson.name}@${pkgJson.version} (${dryRun ? 'dry-run' : 'live'})...\n`);
  try {
    execFileSync('npm', publishArgs, {
      cwd: pkgDir,
      stdio: 'inherit',
    });
  } catch (err) {
    process.stderr.write(
      `\nFailed publishing ${pkgJson.name}. If NPM requires 2FA (E403), re-run with --otp=<code> or use a Granular Access Token with "Bypass 2FA" enabled.\n`,
    );
    process.exit(1);
  }
}

process.stdout.write('\nAll 4 packages processed successfully.\n');
