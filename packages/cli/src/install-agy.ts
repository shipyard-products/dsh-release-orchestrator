import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'dsh-release-orchestrator';
const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface InstallAgyOptions {
  home?: string;
  sourceDir?: string;
  pluginDir?: string;
  repoRoot?: string;
  nodePath?: string;
  dryRun?: boolean;
  force?: boolean;
  useNpx?: boolean;
}

export interface InstallAgyResult {
  ok: boolean;
  pluginId: string;
  pluginDir: string;
  sourceDir: string;
  existed: boolean;
  dryRun: boolean;
  mode: 'local-node' | 'npx';
  filesCopied: string[];
  mcpCommand: string;
  mcpArgs: string[];
  sidecarCommand: string;
  sidecarArgs: string[];
  validateCommand: string;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function listRelativeFiles(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (currentDir: string): void => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const abs = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        results.push(relative(rootDir, abs).split('\\').join('/'));
      }
    }
  };
  walk(rootDir);
  return results;
}

export function installAgyPlugin(options: InstallAgyOptions = {}): InstallAgyResult {
  const home = options.home ?? homedir();
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const sourceDir = resolve(options.sourceDir ?? join(repoRoot, 'integrations', 'agy-plugin'));
  const pluginDir = resolve(
    options.pluginDir ?? join(home, '.gemini', 'config', 'plugins', PLUGIN_ID),
  );
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const useNpx = options.useNpx === true;
  const nodePath = options.nodePath ?? process.execPath;

  if (!existsSync(join(sourceDir, 'plugin.json')) || !existsSync(join(sourceDir, 'mcp_config.json'))) {
    throw new Error(`Invalid AGY plugin source directory (missing plugin.json or mcp_config.json): ${sourceDir}`);
  }

  const existed = existsSync(pluginDir);
  if (existed && !force && !dryRun) {
    throw new Error(
      `AGY plugin directory already exists: ${pluginDir}. Pass --force to overwrite safely.`,
    );
  }

  const mcpCommand = useNpx ? 'npx' : nodePath;
  const mcpArgs = useNpx
    ? ['-y', '@ai-workspace-lab/release-orchestrator-mcp']
    : [join(repoRoot, 'packages', 'mcp-server', 'src', 'stdio.ts')];

  const sidecarCommand = useNpx ? 'npx' : nodePath;
  const sidecarArgs = useNpx
    ? ['-y', '@ai-workspace-lab/release-orchestrator-cli', 'ui']
    : [join(repoRoot, 'packages', 'cli', 'src', 'cli.ts'), 'ui'];

  const filesCopied = listRelativeFiles(sourceDir);

  if (!dryRun) {
    if (existed && force) {
      rmSync(pluginDir, { recursive: true, force: true });
    }
    mkdirSync(pluginDir, { recursive: true });
    cpSync(sourceDir, pluginDir, { recursive: true });

    const mcpConfigPath = join(pluginDir, 'mcp_config.json');
    const mcpConfig = JSON.parse(readFileSync(mcpConfigPath, 'utf8')) as {
      mcpServers?: Record<string, { command?: string; args?: string[]; [k: string]: unknown }>;
    };
    const servers = mcpConfig.mcpServers ?? {};
    const existingRo = servers.ro ?? {};
    servers.ro = {
      ...existingRo,
      command: mcpCommand,
      args: mcpArgs,
    };
    writeJsonAtomic(mcpConfigPath, {
      ...mcpConfig,
      mcpServers: servers,
    });

    const sidecarPath = join(pluginDir, 'sidecars', 'release-orchestrator', 'sidecar.json');
    if (existsSync(sidecarPath)) {
      const sidecarConfig = JSON.parse(readFileSync(sidecarPath, 'utf8')) as Record<string, unknown>;
      sidecarConfig.command = sidecarCommand;
      sidecarConfig.args = sidecarArgs;
      writeJsonAtomic(sidecarPath, sidecarConfig);
    }
  }

  return {
    ok: true,
    pluginId: PLUGIN_ID,
    pluginDir,
    sourceDir,
    existed,
    dryRun,
    mode: useNpx ? 'npx' : 'local-node',
    filesCopied,
    mcpCommand,
    mcpArgs,
    sidecarCommand,
    sidecarArgs,
    validateCommand: `agy plugin validate --strict ${pluginDir}`,
  };
}
