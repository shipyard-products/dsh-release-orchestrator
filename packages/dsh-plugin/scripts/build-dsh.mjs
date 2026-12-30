import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = resolve(packageDir, 'lib');
mkdirSync(outputDir, { recursive: true });
rmSync(resolve(outputDir, 'client.js'), { force: true });
rmSync(resolve(outputDir, '.dsh-client.cjs'), { force: true });

execFileSync('esbuild', [
  'src/index.ts', '--bundle', '--platform=node', '--format=esm', '--target=node22',
  `--outfile=${resolve(outputDir, 'index.js')}`,
], { cwd: packageDir, stdio: 'inherit' });

const temporaryClientBundle = resolve(outputDir, '.dsh-client.cjs');
execFileSync('esbuild', [
  'src/dsh-client.ts', '--bundle', '--platform=browser', '--format=cjs', '--target=es2022',
  '--external:react', '--external:react/jsx-runtime', `--outfile=${temporaryClientBundle}`,
], { cwd: packageDir, stdio: 'inherit' });
const clientSource = readFileSync(temporaryClientBundle, 'utf8');
rmSync(temporaryClientBundle, { force: true });

const moduleId = '@ai-workspace-lab/dsh-release-orchestrator';
writeFileSync(
  resolve(outputDir, 'dsh-client.js'),
  `window.__ModuleLoader__.load({\n` +
    `  id: ${JSON.stringify(moduleId)},\n` +
    `  factory: (require) => {\n` +
    `    var module = { exports: {} };\n` +
    `    var exports = module.exports;\n` +
    `${clientSource.split('\n').map((line) => `    ${line}`).join('\n')}\n` +
    `    return module.exports;\n` +
    `  }\n` +
    `});\n`,
  'utf8',
);
