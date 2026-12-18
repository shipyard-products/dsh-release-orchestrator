#!/usr/bin/env node
import { publishNpmBatch } from '../packages/cli/src/publish-npm.ts';

const args = process.argv.slice(2);
let dryRun = false;
let otp;
let tag = 'latest';
let scope = '@ai-workspace-lab/';
let build = true;
let json = false;
const dirs = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--no-build') {
    build = false;
  } else if (arg === '--json') {
    json = true;
  } else if (arg === '--otp' && args[i + 1]) {
    otp = args[++i];
  } else if (arg.startsWith('--otp=')) {
    otp = arg.slice(6);
  } else if (arg === '--tag' && args[i + 1]) {
    tag = args[++i];
  } else if (arg.startsWith('--tag=')) {
    tag = arg.slice(6);
  } else if (arg === '--scope' && args[i + 1]) {
    scope = args[++i];
  } else if (arg.startsWith('--scope=')) {
    scope = arg.slice(8);
  } else if (arg === '--dirs' && args[i + 1]) {
    dirs.push(...args[++i].split(',').map((s) => s.trim()).filter(Boolean));
  } else if (arg.startsWith('--dirs=')) {
    dirs.push(...arg.slice(7).split(',').map((s) => s.trim()).filter(Boolean));
  }
}

const report = publishNpmBatch({ dirs, scope, dryRun, otp, tag, build });

if (json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(
    `NPM Batch Publish (${dryRun ? 'dry-run' : 'live'}, user=${report.npmUser ?? 'unknown'}, scope=${report.scope})\n`,
  );
  for (const r of report.results) {
    process.stdout.write(`  [${r.status}] ${r.name}@${r.version} — ${r.detail}\n`);
  }
  process.stdout.write(
    `Summary: total=${report.summary.total} published=${report.summary.published} dryRun=${report.summary.dryRun} skippedAlready=${report.summary.skippedAlreadyPublished} skippedScope=${report.summary.skippedScope} failed=${report.summary.failed}\n`,
  );
}

if (!report.ok) {
  process.exit(1);
}
