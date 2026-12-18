import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '@ai-workspace-lab/release-orchestrator-core';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  [key: string]: unknown;
}

export interface DiscoveredNpmPackage {
  repoDir: string;
  pkgDir: string;
  manifest: PackageManifest;
}

export type PublishItemStatus =
  | 'published'
  | 'dry_run'
  | 'skipped_already_published'
  | 'skipped_scope'
  | 'failed';

export interface PublishPackageResult {
  name: string;
  version: string;
  pkgDir: string;
  repoDir: string;
  status: PublishItemStatus;
  detail: string;
  registryUrl?: string;
}

export interface PublishNpmBatchOptions {
  dirs?: string[];
  scope?: string;
  dryRun?: boolean;
  otp?: string;
  tag?: string;
  build?: boolean;
  cwd?: string;
  skipWhoami?: boolean;
  execFn?: (cmd: string, args: readonly string[], cwd: string) => string;
}

export interface PublishNpmBatchResult {
  ok: boolean;
  npmUser?: string;
  scope: string;
  tag: string;
  dryRun: boolean;
  summary: {
    total: number;
    published: number;
    dryRun: number;
    skippedAlreadyPublished: number;
    skippedScope: number;
    failed: number;
  };
  results: PublishPackageResult[];
}

function defaultExec(cmd: string, args: readonly string[], cwd: string): string {
  return execFileSync(cmd, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
}

function readManifest(pkgDir: string): PackageManifest | null {
  const pkgPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgPath)) {
    return null;
  }
  const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageManifest;
  if (!parsed.name || !parsed.version) {
    return null;
  }
  return parsed;
}

export function discoverPublishTargets(
  dirs: readonly string[],
  cwd: string = DEFAULT_REPO_ROOT,
): DiscoveredNpmPackage[] {
  const resolvedDirs =
    dirs.length > 0 ? dirs.map((d) => resolve(cwd, d)) : [DEFAULT_REPO_ROOT];
  const seenPkgDirs = new Set<string>();
  const discovered: DiscoveredNpmPackage[] = [];

  for (const repoDir of resolvedDirs) {
    const rootPkg = readManifest(repoDir);
    if (!rootPkg) {
      continue;
    }

    const packagesRoot = join(repoDir, 'packages');
    if (rootPkg.private && existsSync(packagesRoot)) {
      const subdirs = readdirSync(packagesRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));
      for (const sub of subdirs) {
        const subDir = join(packagesRoot, sub);
        const subPkg = readManifest(subDir);
        if (subPkg && !subPkg.private && !seenPkgDirs.has(subDir)) {
          seenPkgDirs.add(subDir);
          discovered.push({ repoDir, pkgDir: subDir, manifest: subPkg });
        }
      }
      continue;
    }

    if (!rootPkg.private && !seenPkgDirs.has(repoDir)) {
      seenPkgDirs.add(repoDir);
      discovered.push({ repoDir, pkgDir: repoDir, manifest: rootPkg });
    }
  }

  return discovered;
}

export function topoSortPackages(
  packages: readonly DiscoveredNpmPackage[],
): DiscoveredNpmPackage[] {
  const byName = new Map<string, DiscoveredNpmPackage>();
  for (const pkg of packages) {
    byName.set(pkg.manifest.name, pkg);
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: DiscoveredNpmPackage[] = [];

  const visit = (pkg: DiscoveredNpmPackage): void => {
    const name = pkg.manifest.name;
    if (visited.has(name) || visiting.has(name)) {
      return;
    }
    visiting.add(name);
    const depMaps = [
      pkg.manifest.dependencies,
      pkg.manifest.peerDependencies,
      pkg.manifest.optionalDependencies,
    ];
    for (const depMap of depMaps) {
      if (!depMap) continue;
      for (const depName of Object.keys(depMap)) {
        const depPkg = byName.get(depName);
        if (depPkg) {
          visit(depPkg);
        }
      }
    }
    visiting.delete(name);
    visited.add(name);
    ordered.push(pkg);
  };

  for (const pkg of packages) {
    visit(pkg);
  }
  return ordered;
}

function resolveWorkspaceDependencyMap(
  deps: Record<string, string> | undefined,
  versionByName: ReadonlyMap<string, string>,
): { changed: boolean; next: Record<string, string> | undefined } {
  if (!deps) {
    return { changed: false, next: undefined };
  }
  let changed = false;
  const next: Record<string, string> = {};
  for (const [depName, rawRange] of Object.entries(deps)) {
    if (typeof rawRange === 'string' && rawRange.startsWith('workspace:')) {
      const targetVer = versionByName.get(depName);
      if (targetVer) {
        const spec = rawRange.slice('workspace:'.length);
        next[depName] =
          spec === '*' || spec === ''
            ? `^${targetVer}`
            : spec === '^'
              ? `^${targetVer}`
              : spec === '~'
                ? `~${targetVer}`
                : spec;
        changed = true;
        continue;
      }
    }
    next[depName] = rawRange;
  }
  return { changed, next };
}

function withResolvedWorkspaceManifest<T>(
  pkgDir: string,
  versionByName: ReadonlyMap<string, string>,
  fn: () => T,
): T {
  const pkgPath = join(pkgDir, 'package.json');
  const rawText = readFileSync(pkgPath, 'utf8');
  const parsed = JSON.parse(rawText) as PackageManifest;

  const d1 = resolveWorkspaceDependencyMap(parsed.dependencies, versionByName);
  const d2 = resolveWorkspaceDependencyMap(parsed.peerDependencies, versionByName);
  const d3 = resolveWorkspaceDependencyMap(parsed.optionalDependencies, versionByName);

  if (!d1.changed && !d2.changed && !d3.changed) {
    return fn();
  }

  const rewritten: PackageManifest = {
    ...parsed,
    ...(d1.next ? { dependencies: d1.next } : {}),
    ...(d2.next ? { peerDependencies: d2.next } : {}),
    ...(d3.next ? { optionalDependencies: d3.next } : {}),
  };
  writeFileSync(pkgPath, `${JSON.stringify(rewritten, null, 2)}\n`, 'utf8');
  try {
    return fn();
  } finally {
    writeFileSync(pkgPath, rawText, 'utf8');
  }
}

function hasCommand(cmd: string, execFn: (cmd: string, args: readonly string[], cwd: string) => string, cwd: string): boolean {
  try {
    execFn(cmd, ['--version'], cwd);
    return true;
  } catch {
    return false;
  }
}

export function publishNpmBatch(options: PublishNpmBatchOptions = {}): PublishNpmBatchResult {
  const cwd = options.cwd ?? DEFAULT_REPO_ROOT;
  const scope = options.scope ?? '@ai-workspace-lab/';
  const dryRun = options.dryRun === true;
  const tag = options.tag ?? 'latest';
  const shouldBuild = options.build !== false;
  const execFn = options.execFn ?? defaultExec;

  let npmUser: string | undefined;
  if (!options.skipWhoami) {
    try {
      npmUser = execFn('npm', ['whoami'], cwd);
    } catch {
      throw new Error(
        'NPM not authenticated. Run `npm login` or configure a Bypass-2FA Granular Access Token in ~/.npmrc.',
      );
    }
  }

  const rawTargets = discoverPublishTargets(options.dirs ?? [], cwd);
  const results: PublishPackageResult[] = [];
  const inScope: DiscoveredNpmPackage[] = [];

  for (const target of rawTargets) {
    if (scope && !target.manifest.name.startsWith(scope)) {
      results.push({
        name: target.manifest.name,
        version: target.manifest.version,
        pkgDir: target.pkgDir,
        repoDir: target.repoDir,
        status: 'skipped_scope',
        detail: `Skipped: package does not match scope "${scope}".`,
      });
      continue;
    }
    inScope.push(target);
  }

  const ordered = topoSortPackages(inScope);
  const versionByName = new Map(ordered.map((t) => [t.manifest.name, t.manifest.version]));

  for (const target of ordered) {
    const { name, version, scripts } = target.manifest;
    const registryUrl = `https://www.npmjs.com/package/${name}`;

    // 1. Idempotency check against npm registry
    let alreadyPublished = false;
    try {
      const remoteVer = execFn('npm', ['view', `${name}@${version}`, 'version'], target.pkgDir);
      if (remoteVer.trim() === version) {
        alreadyPublished = true;
      }
    } catch {
      alreadyPublished = false;
    }

    if (alreadyPublished) {
      results.push({
        name,
        version,
        pkgDir: target.pkgDir,
        repoDir: target.repoDir,
        status: 'skipped_already_published',
        detail: `Version ${version} already exists on npm.`,
        registryUrl,
      });
      continue;
    }

    // 2. Build if requested and build script exists
    if (shouldBuild && scripts && typeof scripts.build === 'string' && scripts.build.trim() !== '') {
      const usePnpm =
        (existsSync(join(target.pkgDir, 'pnpm-lock.yaml')) ||
          existsSync(join(target.repoDir, 'pnpm-lock.yaml'))) &&
        hasCommand('pnpm', execFn, target.pkgDir);
      const pm = usePnpm ? 'pnpm' : 'npm';
      try {
        execFn(pm, ['run', 'build'], target.pkgDir);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          name,
          version,
          pkgDir: target.pkgDir,
          repoDir: target.repoDir,
          status: 'failed',
          detail: `Build failed (${pm} run build): ${redactSecrets(msg).slice(0, 300)}`,
        });
        continue;
      }
    }

    // 3. Publish (resolving workspace:* ranges safely during pack/publish)
    const publishArgs = ['publish', '--access', 'public', '--tag', tag];
    if (dryRun) {
      publishArgs.push('--dry-run');
    }
    if (options.otp) {
      publishArgs.push('--otp', options.otp);
    }

    try {
      withResolvedWorkspaceManifest(target.pkgDir, versionByName, () => {
        execFn('npm', publishArgs, target.pkgDir);
      });

      if (!dryRun) {
        let verified = '';
        try {
          verified = execFn('npm', ['view', name, 'version'], target.pkgDir).trim();
        } catch {
          verified = '';
        }
        results.push({
          name,
          version,
          pkgDir: target.pkgDir,
          repoDir: target.repoDir,
          status: 'published',
          detail: verified
            ? `Published and verified version ${verified} on npm.`
            : `Published ${name}@${version} to npm (registry index propagation pending).`,
          registryUrl,
        });
      } else {
        results.push({
          name,
          version,
          pkgDir: target.pkgDir,
          repoDir: target.repoDir,
          status: 'dry_run',
          detail: `Dry-run publish passed for ${name}@${version}.`,
          registryUrl,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        name,
        version,
        pkgDir: target.pkgDir,
        repoDir: target.repoDir,
        status: 'failed',
        detail: `Publish failed: ${redactSecrets(msg).slice(0, 350)}`,
      });
    }
  }

  const summary = {
    total: results.length,
    published: results.filter((r) => r.status === 'published').length,
    dryRun: results.filter((r) => r.status === 'dry_run').length,
    skippedAlreadyPublished: results.filter((r) => r.status === 'skipped_already_published').length,
    skippedScope: results.filter((r) => r.status === 'skipped_scope').length,
    failed: results.filter((r) => r.status === 'failed').length,
  };

  return {
    ok: summary.failed === 0,
    npmUser,
    scope,
    tag,
    dryRun,
    summary,
    results,
  };
}
