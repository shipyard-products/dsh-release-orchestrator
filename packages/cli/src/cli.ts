#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runCli } from './index.ts';

function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const resolvedEntry = realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(resolvedEntry).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  const exitCode = await runCli(process.argv.slice(2));
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
