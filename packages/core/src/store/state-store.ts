import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertNoPlaintextSecrets, redactObject } from '../security/redactor.ts';
import type {
  ImmutableLedgerEntry,
  PlatformId,
  ReleaseProjectConfig,
  ReleaseRun,
  RunSummary,
} from '../types.ts';
import { validateProjectConfig } from '../validation.ts';

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export class ImmutableReleaseError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(
    message: string,
    code = 'immutable_release_violation',
    statusCode = 409,
  ) {
    super(message);
    this.name = 'ImmutableReleaseError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface LedgerDoc {
  version: 1;
  entries: Record<string, ImmutableLedgerEntry>;
}

function ledgerKey(projectId: string, tag: string, buildNumber: number): string {
  return `${projectId}::${tag}::${buildNumber}`;
}

function digestsDiffer(
  existing: Partial<Record<PlatformId, string[]>>,
  incoming: Partial<Record<PlatformId, string[]>>,
): boolean {
  const keys = new Set([...Object.keys(existing), ...Object.keys(incoming)]) as Set<PlatformId>;
  for (const key of keys) {
    const a = [...(existing[key] ?? [])].sort();
    const b = [...(incoming[key] ?? [])].sort();
    if (a.length > 0 && b.length > 0 && JSON.stringify(a) !== JSON.stringify(b)) {
      return true;
    }
  }
  return false;
}

export interface StateStoreOptions {
  homeDir?: string;
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

function assertSafeId(id: string, label: string): string {
  if (typeof id !== 'string' || !SAFE_ID_PATTERN.test(id)) {
    throw new Error(`Invalid ${label} "${String(id)}".`);
  }
  return id;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error on failed atomic write
    }
    throw err;
  }
}

export class SharedStateStore {
  private readonly projectsFile: string;
  private readonly ledgerFile: string;
  private readonly runsDir: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  constructor(options?: StateStoreOptions) {
    const explicitHome = options?.homeDir?.trim();
    const envHome = process.env.RELEASE_ORCH_HOME?.trim();
    const baseHome = explicitHome || envHome;

    if (baseHome) {
      this.projectsFile = join(baseHome, 'projects.json');
      this.ledgerFile = join(baseHome, 'ledger.json');
      this.runsDir = join(baseHome, 'runs');
    } else {
      const home = homedir();
      this.projectsFile = join(
        home,
        '.config',
        'release-orchestrator',
        'projects.json',
      );
      this.ledgerFile = join(
        home,
        '.local',
        'state',
        'release-orchestrator',
        'ledger.json',
      );
      this.runsDir = join(
        home,
        '.local',
        'state',
        'release-orchestrator',
        'runs',
      );
    }

    this.lockTimeoutMs = options?.lockTimeoutMs ?? 5_000;
    this.staleLockMs = options?.staleLockMs ?? 30_000;
  }

  getProjectsFilePath(): string {
    return this.projectsFile;
  }

  getLedgerFilePath(): string {
    return this.ledgerFile;
  }

  getRunsDir(): string {
    return this.runsDir;
  }

  private getRunFilePath(runId: string): string {
    const safeId = assertSafeId(runId, 'runId');
    return join(this.runsDir, `${safeId}.json`);
  }

  private getRunLockPath(runId: string): string {
    const safeId = assertSafeId(runId, 'runId');
    return join(this.runsDir, `${safeId}.lock`);
  }

  private async withLock<T>(
    lockPath: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    mkdirSync(dirname(lockPath), { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;

    while (!acquired) {
      try {
        const fd = openSync(lockPath, 'wx');
        try {
          writeSync(
            fd,
            JSON.stringify({
              pid: process.pid,
              acquiredAt: new Date().toISOString(),
            }),
          );
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }

        // Check for stale lockfile left behind by a crashed process
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > this.staleLockMs) {
            try {
              unlinkSync(lockPath);
              continue;
            } catch {
              // Another process may have removed or replaced it
            }
          }
        } catch {
          // Lockfile disappeared concurrently; retry immediately
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for state lock "${lockPath}" after ${this.lockTimeoutMs}ms.`,
          );
        }
        await sleep(15);
      }
    }

    try {
      return await fn();
    } finally {
      try {
        unlinkSync(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
    }
  }

  private readProjectsSync(): ReleaseProjectConfig[] {
    if (!existsSync(this.projectsFile)) {
      return [];
    }
    const raw = readFileSync(this.projectsFile, 'utf8');
    if (!raw.trim()) {
      return [];
    }
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as ReleaseProjectConfig[];
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { projects?: unknown }).projects)
    ) {
      return (parsed as { projects: ReleaseProjectConfig[] }).projects;
    }
    return [];
  }

  async listProjects(): Promise<ReleaseProjectConfig[]> {
    return this.readProjectsSync();
  }

  async getProject(projectId: string): Promise<ReleaseProjectConfig | null> {
    assertSafeId(projectId, 'projectId');
    const projects = this.readProjectsSync();
    return projects.find((item) => item.id === projectId) ?? null;
  }

  async saveProject(
    project: ReleaseProjectConfig,
  ): Promise<ReleaseProjectConfig> {
    validateProjectConfig(project);
    const lockPath = `${this.projectsFile}.lock`;
    return this.withLock(lockPath, () => {
      const existing = this.readProjectsSync();
      const idx = existing.findIndex((item) => item.id === project.id);
      const nextList = [...existing];
      if (idx >= 0) {
        nextList[idx] = project;
      } else {
        nextList.push(project);
      }
      atomicWriteJson(this.projectsFile, nextList);
      return project;
    });
  }

  private readRunSync(runId: string): ReleaseRun | null {
    const filePath = this.getRunFilePath(runId);
    if (!existsSync(filePath)) {
      return null;
    }
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) {
      return null;
    }
    return JSON.parse(raw) as ReleaseRun;
  }

  async getRun(runId: string): Promise<ReleaseRun | null> {
    return this.readRunSync(runId);
  }

  async saveRun(run: ReleaseRun): Promise<ReleaseRun> {
    const lockPath = this.getRunLockPath(run.runId);
    return this.withLock(lockPath, () => {
      const sanitized = redactObject(run);
      atomicWriteJson(this.getRunFilePath(run.runId), sanitized);
      return sanitized;
    });
  }

  async updateRun(
    runId: string,
    updater: (current: ReleaseRun) => ReleaseRun,
  ): Promise<ReleaseRun> {
    const lockPath = this.getRunLockPath(runId);
    return this.withLock(lockPath, () => {
      const current = this.readRunSync(runId);
      if (!current) {
        throw new Error(`Release run "${runId}" not found.`);
      }
      const next = redactObject(updater(current));
      atomicWriteJson(this.getRunFilePath(runId), next);
      return next;
    });
  }

  async listRuns(projectId?: string): Promise<RunSummary[]> {
    if (!existsSync(this.runsDir)) {
      return [];
    }
    const entries = readdirSync(this.runsDir);
    const summaries: RunSummary[] = [];

    for (const entry of entries) {
      if (!entry.endsWith('.json')) {
        continue;
      }
      const fullPath = join(this.runsDir, entry);
      try {
        const raw = readFileSync(fullPath, 'utf8');
        if (!raw.trim()) {
          continue;
        }
        const run = JSON.parse(raw) as ReleaseRun;
        if (projectId && run.projectId !== projectId) {
          continue;
        }
        summaries.push({
          runId: run.runId,
          projectId: run.projectId,
          tag: run.tag,
          version: run.version,
          buildNumber: run.buildNumber,
          status: run.status,
          currentStage: run.currentStage,
          dryRun: run.dryRun,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
          requestedByHost: run.requestedByHost,
        });
      } catch {
        // Ignore unreadable or non-run JSON files
      }
    }

    summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return summaries;
  }

  private readLedgerSync(): LedgerDoc {
    if (!existsSync(this.ledgerFile)) {
      return { version: 1, entries: {} };
    }
    const raw = readFileSync(this.ledgerFile, 'utf8');
    if (!raw.trim()) {
      return { version: 1, entries: {} };
    }
    const parsed = JSON.parse(raw) as Partial<LedgerDoc>;
    return {
      version: 1,
      entries: parsed.entries ?? {},
    };
  }

  async listLedgerEntries(projectId?: string): Promise<ImmutableLedgerEntry[]> {
    const doc = this.readLedgerSync();
    return Object.values(doc.entries)
      .filter((entry) => !projectId || entry.projectId === projectId)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  }

  async assertLedgerNotPublished(
    projectId: string,
    tag: string,
    buildNumber: number,
    allowRunId?: string,
  ): Promise<void> {
    const doc = this.readLedgerSync();
    const existing = doc.entries[ledgerKey(projectId, tag, buildNumber)];
    if (
      existing &&
      existing.status === 'published' &&
      (!allowRunId || existing.runId !== allowRunId)
    ) {
      throw new ImmutableReleaseError(
        `Immutable ledger guard: ${projectId} ${tag} (build #${buildNumber}) was already published in run "${existing.runId}". Increment buildNumber and cut a new tag instead of overwriting published artifacts.`,
      );
    }
  }

  async recordLedgerEntry(entry: ImmutableLedgerEntry): Promise<ImmutableLedgerEntry> {
    assertNoPlaintextSecrets(entry);
    const lockPath = `${this.ledgerFile}.lock`;
    return this.withLock(lockPath, () => {
      const doc = this.readLedgerSync();
      const key = ledgerKey(entry.projectId, entry.tag, entry.buildNumber);
      const prev = doc.entries[key];
      if (
        prev &&
        prev.status === 'published' &&
        prev.runId !== entry.runId &&
        digestsDiffer(prev.digests, entry.digests)
      ) {
        throw new ImmutableReleaseError(
          `Cannot overwrite immutable ledger entry ${key} (existing run "${prev.runId}") with different artifact digests.`,
        );
      }
      const sanitized = redactObject(entry);
      doc.entries[key] = sanitized;
      atomicWriteJson(this.ledgerFile, doc);
      return sanitized;
    });
  }
}
