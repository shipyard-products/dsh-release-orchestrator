import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDefaultProjectPresets } from './presets.js'
import {
  assertNoPlaintextSecrets,
  redactReleaseText,
  sanitizeValueForOutput,
} from './redaction.js'
import {
  assertSupportedPlatforms,
  type ImmutableLedgerEntry,
  type ReleaseArtifact,
  type ReleaseLogEntry,
  type ReleasePlatform,
  type ReleaseProjectConfig,
  type ReleaseRun,
  type ReleaseRunSummary,
} from './types.js'

export class ImmutableReleaseError extends Error {
  readonly code: string
  readonly statusCode: number

  constructor(message: string, code = 'immutable_release_violation', statusCode = 409) {
    super(message)
    this.name = 'ImmutableReleaseError'
    this.code = code
    this.statusCode = statusCode
  }
}

export interface StoreOptions {
  readonly dshHome?: string
  readonly dataDir?: string
}

interface RunsIndexDoc {
  readonly version: 1
  readonly runs: ReleaseRunSummary[]
}

interface LedgerDoc {
  readonly version: 1
  readonly entries: Record<string, ImmutableLedgerEntry>
}

interface ProjectsDoc {
  readonly version: 1
  readonly projects: Record<string, ReleaseProjectConfig>
}

export function resolveOrchestratorDataDir(options: StoreOptions = {}): string {
  if (options.dataDir?.trim()) {
    return path.resolve(options.dataDir.trim())
  }
  const dshHome =
    options.dshHome?.trim()
    || process.env.DSH_HOME?.trim()
    || path.join(os.homedir(), '.dsh')
  return path.join(path.resolve(dshHome), 'data', 'release-orchestrator')
}

function summarizeRun(run: ReleaseRun): ReleaseRunSummary {
  return {
    runId: run.runId,
    projectId: run.projectId,
    version: run.version,
    buildNumber: run.buildNumber,
    tag: run.tag,
    dryRun: run.dryRun,
    status: run.status,
    ...(run.currentStage ? { currentStage: run.currentStage } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
  }
}

function ledgerKey(projectId: string, tag: string, buildNumber: number): string {
  return `${projectId}::${tag}::${buildNumber}`
}

export class ReleaseOrchestratorStore {
  readonly dataDir: string
  readonly projectsPath: string
  readonly ledgerPath: string
  readonly runsDir: string
  readonly runsIndexPath: string
  readonly #seqCounters = new Map<string, number>()

  constructor(options: StoreOptions = {}) {
    this.dataDir = resolveOrchestratorDataDir(options)
    this.projectsPath = path.join(this.dataDir, 'projects.json')
    this.ledgerPath = path.join(this.dataDir, 'ledger.json')
    this.runsDir = path.join(this.dataDir, 'runs')
    this.runsIndexPath = path.join(this.runsDir, 'index.json')
  }

  ensureDirs(): void {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.runsDir, { recursive: true, mode: 0o700 })
  }

  #writeJsonAtomic(filePath: string, payload: unknown): void {
    this.ensureDirs()
    assertNoPlaintextSecrets(payload)
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    renameSync(tmpPath, filePath)
  }

  #readJsonSafe<T>(filePath: string): T | undefined {
    if (!existsSync(filePath)) return undefined
    const raw = readFileSync(filePath, 'utf8').trim()
    if (!raw) return undefined
    return JSON.parse(raw) as T
  }

  // ========================================================================
  // Projects
  // ========================================================================

  #loadProjectsDoc(): ProjectsDoc {
    const existing = this.#readJsonSafe<ProjectsDoc>(this.projectsPath)
    if (existing && existing.projects && typeof existing.projects === 'object') {
      return existing
    }
    const defaults: Record<string, ReleaseProjectConfig> = {}
    for (const preset of createDefaultProjectPresets()) {
      defaults[preset.id] = preset
    }
    const doc: ProjectsDoc = { version: 1, projects: defaults }
    this.#writeJsonAtomic(this.projectsPath, doc)
    return doc
  }

  listProjects(): ReleaseProjectConfig[] {
    const doc = this.#loadProjectsDoc()
    return Object.values(doc.projects).map((proj) => sanitizeValueForOutput(proj))
  }

  getProject(projectId: string): ReleaseProjectConfig | undefined {
    const doc = this.#loadProjectsDoc()
    const found = doc.projects[projectId]
    return found ? sanitizeValueForOutput(found) : undefined
  }

  saveProject(config: ReleaseProjectConfig): ReleaseProjectConfig {
    assertNoPlaintextSecrets(config)
    const platformKeys = Object.keys(config.platforms ?? {})
    assertSupportedPlatforms(platformKeys)
    const doc = this.#loadProjectsDoc()
    const nextConfig: ReleaseProjectConfig = {
      ...config,
      updatedAt: new Date().toISOString(),
    }
    const nextDoc: ProjectsDoc = {
      version: 1,
      projects: {
        ...doc.projects,
        [config.id]: nextConfig,
      },
    }
    this.#writeJsonAtomic(this.projectsPath, nextDoc)
    return sanitizeValueForOutput(nextConfig)
  }

  // ========================================================================
  // Runs & Logs
  // ========================================================================

  #loadRunsIndex(): RunsIndexDoc {
    const existing = this.#readJsonSafe<RunsIndexDoc>(this.runsIndexPath)
    if (existing && Array.isArray(existing.runs)) {
      return existing
    }
    return { version: 1, runs: [] }
  }

  listRuns(filter?: { readonly projectId?: string; readonly limit?: number }): ReleaseRunSummary[] {
    const index = this.#loadRunsIndex()
    let items = [...index.runs]
    if (filter?.projectId) {
      items = items.filter((r) => r.projectId === filter.projectId)
    }
    if (filter?.limit && filter.limit > 0) {
      items = items.slice(0, filter.limit)
    }
    return items
  }

  runDir(runId: string): string {
    return path.join(this.runsDir, runId)
  }

  getRun(runId: string): ReleaseRun | undefined {
    const runPath = path.join(this.runDir(runId), 'run.json')
    const found = this.#readJsonSafe<ReleaseRun>(runPath)
    return found ? sanitizeValueForOutput(found) : undefined
  }

  saveRun(run: ReleaseRun): ReleaseRun {
    const sanitized = sanitizeValueForOutput(run)
    assertNoPlaintextSecrets(sanitized)
    const runPath = path.join(this.runDir(sanitized.runId), 'run.json')
    this.#writeJsonAtomic(runPath, sanitized)

    const index = this.#loadRunsIndex()
    const summary = summarizeRun(sanitized)
    const filtered = index.runs.filter((item) => item.runId !== sanitized.runId)
    filtered.unshift(summary)
    this.#writeJsonAtomic(this.runsIndexPath, {
      version: 1,
      runs: filtered.slice(0, 200),
    })
    return sanitized
  }

  appendLog(
    runId: string,
    entry: Omit<ReleaseLogEntry, 'seq' | 'timestamp'>,
  ): ReleaseLogEntry {
    this.ensureDirs()
    const dir = this.runDir(runId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const logPath = path.join(dir, 'logs.ndjson')

    let nextSeq = this.#seqCounters.get(runId)
    if (nextSeq === undefined) {
      if (existsSync(logPath)) {
        const lines = readFileSync(logPath, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
        nextSeq = lines.length
      } else {
        nextSeq = 0
      }
    }
    nextSeq += 1
    this.#seqCounters.set(runId, nextSeq)

    const fullEntry: ReleaseLogEntry = {
      seq: nextSeq,
      timestamp: new Date().toISOString(),
      level: entry.level,
      ...(entry.stageId ? { stageId: entry.stageId } : {}),
      ...(entry.platform ? { platform: entry.platform } : {}),
      source: entry.source,
      message: redactReleaseText(entry.message),
    }

    appendFileSync(logPath, `${JSON.stringify(fullEntry)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    return fullEntry
  }

  readLogs(
    runId: string,
    afterSeq = 0,
  ): { readonly logs: ReleaseLogEntry[]; readonly lastSeq: number } {
    const logPath = path.join(this.runDir(runId), 'logs.ndjson')
    if (!existsSync(logPath)) {
      return { logs: [], lastSeq: 0 }
    }
    const rawLines = readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
    const logs: ReleaseLogEntry[] = []
    let lastSeq = 0
    for (const line of rawLines) {
      try {
        const parsed = JSON.parse(line) as ReleaseLogEntry
        if (parsed.seq > lastSeq) lastSeq = parsed.seq
        if (parsed.seq > afterSeq) {
          logs.push({
            ...parsed,
            message: redactReleaseText(parsed.message),
          })
        }
      } catch {
        // Ignore partial line if concurrent read occurs.
      }
    }
    return { logs, lastSeq }
  }

  writeReport(runId: string, markdown: string): string {
    this.ensureDirs()
    const dir = this.runDir(runId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const redacted = redactReleaseText(markdown)
    assertNoPlaintextSecrets({ report: redacted })
    const reportPath = path.join(dir, 'report.md')
    const tmpPath = `${reportPath}.tmp.${process.pid}.${randomUUID()}`
    writeFileSync(tmpPath, redacted, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, reportPath)
    return reportPath
  }

  // ========================================================================
  // Immutable Release Ledger
  // ========================================================================

  #loadLedgerDoc(): LedgerDoc {
    const existing = this.#readJsonSafe<LedgerDoc>(this.ledgerPath)
    if (existing && existing.entries && typeof existing.entries === 'object') {
      return existing
    }
    return { version: 1, entries: {} }
  }

  getLedgerEntry(
    projectId: string,
    tag: string,
    buildNumber: number,
  ): ImmutableLedgerEntry | undefined {
    const doc = this.#loadLedgerDoc()
    return doc.entries[ledgerKey(projectId, tag, buildNumber)]
  }

  verifyAndRecordArtifact(
    projectId: string,
    tag: string,
    buildNumber: number,
    artifact: ReleaseArtifact,
  ): ImmutableLedgerEntry {
    const doc = this.#loadLedgerDoc()
    const key = ledgerKey(projectId, tag, buildNumber)
    const artifactKey = `${artifact.platform}:${artifact.filename}`
    const existingEntry: ImmutableLedgerEntry = doc.entries[key] ?? {
      key,
      projectId,
      tag,
      buildNumber,
      artifacts: {},
      storeSubmissions: {},
    }

    const prevArtifact = existingEntry.artifacts[artifactKey]
    if (prevArtifact && prevArtifact.sha256 !== artifact.sha256) {
      throw new ImmutableReleaseError(
        `Immutable artifact violation for (${projectId}, ${tag}, build ${buildNumber}) ${artifactKey}: existing sha256=${prevArtifact.sha256.slice(0, 12)} cannot be overwritten with ${artifact.sha256.slice(0, 12)}. Bump buildNumber or tag.`,
      )
    }

    const updatedEntry: ImmutableLedgerEntry = {
      ...existingEntry,
      artifacts: {
        ...existingEntry.artifacts,
        [artifactKey]: {
          platform: artifact.platform,
          filename: artifact.filename,
          sha256: artifact.sha256,
          recordedAt: prevArtifact?.recordedAt ?? new Date().toISOString(),
        },
      },
    }

    this.#writeJsonAtomic(this.ledgerPath, {
      version: 1,
      entries: {
        ...doc.entries,
        [key]: updatedEntry,
      },
    })

    return updatedEntry
  }

  assertStoreUploadAllowed(
    projectId: string,
    tag: string,
    buildNumber: number,
    platform: ReleasePlatform,
    target: string,
  ): void {
    const doc = this.#loadLedgerDoc()
    const submissionKey = `${platform}:${target}`

    const exactKey = ledgerKey(projectId, tag, buildNumber)
    const exact = doc.entries[exactKey]
    if (exact?.storeSubmissions[submissionKey]) {
      throw new ImmutableReleaseError(
        `Immutable store build violation: (${projectId}, ${tag}, build ${buildNumber}) was already submitted to ${target} (${platform}). Silently overwriting a published store build is prohibited.`,
      )
    }

    for (const entry of Object.values(doc.entries)) {
      if (entry.projectId !== projectId) continue
      const existingSub = entry.storeSubmissions[submissionKey]
      if (!existingSub) continue
      if (entry.buildNumber >= buildNumber) {
        throw new ImmutableReleaseError(
          `Store build monotonicity violation for ${projectId} ${platform}/${target}: buildNumber ${buildNumber} must be strictly greater than already-submitted build ${entry.buildNumber} (${entry.tag}).`,
        )
      }
    }
  }

  recordStoreSubmission(
    projectId: string,
    tag: string,
    buildNumber: number,
    platform: ReleasePlatform,
    target: string,
    track?: string,
    externalBuildId?: string,
  ): ImmutableLedgerEntry {
    this.assertStoreUploadAllowed(projectId, tag, buildNumber, platform, target)
    const doc = this.#loadLedgerDoc()
    const key = ledgerKey(projectId, tag, buildNumber)
    const submissionKey = `${platform}:${target}`
    const existingEntry: ImmutableLedgerEntry = doc.entries[key] ?? {
      key,
      projectId,
      tag,
      buildNumber,
      artifacts: {},
      storeSubmissions: {},
    }

    const updatedEntry: ImmutableLedgerEntry = {
      ...existingEntry,
      storeSubmissions: {
        ...existingEntry.storeSubmissions,
        [submissionKey]: {
          platform,
          target,
          ...(track ? { track } : {}),
          ...(externalBuildId ? { externalBuildId } : {}),
          submittedAt: new Date().toISOString(),
        },
      },
    }

    this.#writeJsonAtomic(this.ledgerPath, {
      version: 1,
      entries: {
        ...doc.entries,
        [key]: updatedEntry,
      },
    })

    return updatedEntry
  }
}
