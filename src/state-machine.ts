import { randomUUID } from 'node:crypto'
import { redactReleaseText } from './redaction.js'
import { ReleaseOrchestratorStore } from './store.js'
import {
  RELEASE_PLATFORMS,
  RELEASE_STAGES,
  assertSupportedPlatforms,
  type AcpAssistInput,
  type AcpCodeAgentEngine,
  type AcpDispatchRecord,
  type CreateRunInput,
  type CredentialsReadiness,
  type PlatformRunState,
  type PreflightInput,
  type PreflightReport,
  type ReleaseArtifact,
  type ReleaseLogEntry,
  type ReleasePlatform,
  type ReleaseProjectConfig,
  type ReleaseRun,
  type ReleaseStageId,
  type ResumeRunInput,
  type StageResult,
  type StoreUploadOutcome,
} from './types.js'

export interface StageContext {
  readonly run: ReleaseRun
  readonly project: ReleaseProjectConfig
  readonly signal: AbortSignal
  readonly retryPlatforms?: ReadonlySet<ReleasePlatform>
  readonly log: (
    level: ReleaseLogEntry['level'],
    message: string,
    opts?: {
      readonly stageId?: ReleaseStageId
      readonly platform?: ReleasePlatform
      readonly source?: ReleaseLogEntry['source']
    },
  ) => void
  readonly updatePlatform: (
    platform: ReleasePlatform,
    patch: Partial<PlatformRunState>,
  ) => ReleaseRun
  readonly recordAcpDispatch: (record: AcpDispatchRecord) => ReleaseRun
}

export interface StageOutcome {
  readonly status?: 'succeeded' | 'skipped'
  readonly summary?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly artifactsReportPath?: string
  readonly announcementDraft?: { readonly zh: string; readonly en: string }
}

export interface ReleaseStageExecutor {
  runPreflight(
    project: ReleaseProjectConfig,
    input: PreflightInput,
    log?: (level: ReleaseLogEntry['level'], message: string) => void,
  ): Promise<PreflightReport>

  executeStage(
    stageId: ReleaseStageId,
    ctx: StageContext,
  ): Promise<StageOutcome>

  runAcpAssist?(
    project: ReleaseProjectConfig,
    run: ReleaseRun,
    input: AcpAssistInput,
    log: StageContext['log'],
  ): Promise<AcpDispatchRecord>
}

export interface CredentialProbeLike {
  probeAll(): Promise<CredentialsReadiness>
}

export class ReleaseStateMachine {
  readonly #store: ReleaseOrchestratorStore
  readonly #executor: ReleaseStageExecutor
  readonly #credProbe: CredentialProbeLike
  readonly #activeControllers = new Map<string, AbortController>()

  constructor(
    store: ReleaseOrchestratorStore,
    executor: ReleaseStageExecutor,
    credProbe: CredentialProbeLike,
  ) {
    this.#store = store
    this.#executor = executor
    this.#credProbe = credProbe
  }

  getActiveRunIds(): string[] {
    return Array.from(this.#activeControllers.keys())
  }

  async runPreflight(input: PreflightInput): Promise<PreflightReport> {
    const project = this.#requireProject(input.projectId)
    if (input.platforms && input.platforms.length > 0) {
      assertSupportedPlatforms(input.platforms)
    }
    return this.#executor.runPreflight(project, input)
  }

  async createRun(input: CreateRunInput): Promise<ReleaseRun> {
    const project = this.#requireProject(input.projectId)
    if (!input.version?.trim()) {
      throw new Error('version is required (e.g. "1.1.5")')
    }
    if (!Number.isInteger(input.buildNumber) || input.buildNumber <= 0) {
      throw new Error('buildNumber must be a positive integer')
    }

    const selectedPlatforms =
      input.platforms && input.platforms.length > 0
        ? new Set(assertSupportedPlatforms(input.platforms))
        : new Set(
            RELEASE_PLATFORMS.filter((p) => project.platforms[p]?.enabled),
          )

    if (selectedPlatforms.size === 0) {
      throw new Error('At least one supported release platform must be enabled')
    }

    const tag = input.tag?.trim() || `v${input.version.trim()}`
    const credentialsReady = await this.#credProbe.probeAll()
    const now = new Date().toISOString()
    const runId = `rel-${project.id}-${input.version.trim()}-b${input.buildNumber}-${randomUUID().slice(0, 8)}`

    const stages = {} as Record<ReleaseStageId, StageResult>
    for (const stageId of RELEASE_STAGES) {
      stages[stageId] = {
        stageId,
        status: 'pending',
        attempts: 0,
      }
    }

    const platforms = {} as Record<ReleasePlatform, PlatformRunState>
    for (const platform of RELEASE_PLATFORMS) {
      const cfg = project.platforms[platform]
      const enabled = selectedPlatforms.has(platform)
      platforms[platform] = {
        platform,
        enabled,
        backend: cfg?.backend ?? 'local_mac',
        status: enabled ? 'pending' : 'skipped',
        artifacts: [],
      }
    }

    const initialRun: ReleaseRun = {
      runId,
      projectId: project.id,
      repoSlug: project.repoSlug,
      version: input.version.trim(),
      buildNumber: input.buildNumber,
      tag,
      dryRun: input.dryRun ?? false,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      credentialsReady,
      stages,
      platforms,
      acpDispatches: [],
      ...(input.storeLinksOverride
        ? { storeLinksSnapshot: input.storeLinksOverride }
        : { storeLinksSnapshot: project.storeLinks }),
    }

    this.#store.saveRun(initialRun)
    this.#store.appendLog(runId, {
      level: 'info',
      source: 'orchestrator',
      message: `Created release run ${runId} for ${project.id} (${tag}, build ${input.buildNumber}, dryRun=${initialRun.dryRun})`,
    })

    if (input.autoStart === false) {
      return initialRun
    }

    return this.#executeFromStage(runId, 'preflight')
  }

  async resumeRun(runId: string, input: ResumeRunInput = {}): Promise<ReleaseRun> {
    const run = this.#requireRun(runId)
    if (this.#activeControllers.has(runId) || run.status === 'running') {
      throw new Error(`Run ${runId} is already running`)
    }

    const retryPlatforms =
      input.retryPlatforms && input.retryPlatforms.length > 0
        ? new Set(assertSupportedPlatforms(input.retryPlatforms))
        : undefined

    let startStage: ReleaseStageId | undefined = input.fromStage
    if (!startStage) {
      if (retryPlatforms) {
        startStage = 'build_and_sign'
      } else {
        startStage = RELEASE_STAGES.find((id) => {
          const st = run.stages[id]?.status
          return st === 'failed' || st === 'cancelled' || st === 'pending'
        })
      }
    }

    if (!startStage) {
      throw new Error(`Run ${runId} has no failed or pending stages to resume`)
    }

    this.#store.appendLog(runId, {
      level: 'info',
      stageId: startStage,
      source: 'orchestrator',
      message: `Resuming run ${runId} from stage "${startStage}"${retryPlatforms ? ` (platforms: ${Array.from(retryPlatforms).join(', ')})` : ''}`,
    })

    if (input.acpAssist) {
      const project = this.#requireProject(run.projectId)
      await this.dispatchAcpAssist(runId, {
        taskKind:
          input.acpMode === 'worktree_repair'
            ? 'worktree_fix'
            : 'failure_diagnosis',
        engine: input.acpEngine ?? project.acpPolicy.preferredEngine,
        mode: input.acpMode ?? 'readonly',
        stageId: startStage,
      })
    }

    return this.#executeFromStage(runId, startStage, retryPlatforms)
  }

  async cancelRun(runId: string): Promise<ReleaseRun> {
    const run = this.#requireRun(runId)
    const active = this.#activeControllers.get(runId)
    if (active) {
      active.abort()
    }

    const now = new Date().toISOString()
    const nextStages: Record<ReleaseStageId, StageResult> = { ...run.stages }
    for (const stageId of RELEASE_STAGES) {
      if (nextStages[stageId].status === 'running') {
        nextStages[stageId] = {
          ...nextStages[stageId],
          status: 'cancelled',
          finishedAt: now,
          error: 'Cancelled by operator',
        }
      }
    }

    const nextPlatforms: Record<ReleasePlatform, PlatformRunState> = {
      ...run.platforms,
    }
    for (const p of RELEASE_PLATFORMS) {
      if (nextPlatforms[p].status === 'running') {
        nextPlatforms[p] = {
          ...nextPlatforms[p],
          status: 'cancelled',
          finishedAt: now,
          error: 'Cancelled by operator',
        }
      }
    }

    const updated = this.#store.saveRun({
      ...run,
      status: 'cancelled',
      finishedAt: now,
      updatedAt: now,
      stages: nextStages,
      platforms: nextPlatforms,
    })

    this.#store.appendLog(runId, {
      level: 'warn',
      source: 'orchestrator',
      message: `Release run ${runId} cancelled safely.`,
    })
    return updated
  }

  async dispatchAcpAssist(
    runId: string,
    input: AcpAssistInput,
  ): Promise<{ readonly run: ReleaseRun; readonly dispatch: AcpDispatchRecord }> {
    const run = this.#requireRun(runId)
    const project = this.#requireProject(run.projectId)
    if (!this.#executor.runAcpAssist) {
      throw new Error('ACP assist executor is not configured')
    }
    const logger: StageContext['log'] = (level, message, opts) => {
      this.#store.appendLog(runId, {
        level,
        stageId: opts?.stageId ?? input.stageId,
        platform: opts?.platform ?? input.platform,
        source: opts?.source ?? 'acp',
        message,
      })
    }
    const dispatch = await this.#executor.runAcpAssist(project, run, input, logger)
    const latest = this.#requireRun(runId)
    const updated = this.#store.saveRun({
      ...latest,
      updatedAt: new Date().toISOString(),
      acpDispatches: [...latest.acpDispatches, dispatch],
    })
    return { run: updated, dispatch }
  }

  async #executeFromStage(
    runId: string,
    startStage: ReleaseStageId,
    retryPlatforms?: ReadonlySet<ReleasePlatform>,
  ): Promise<ReleaseRun> {
    const project = this.#requireProject(this.#requireRun(runId).projectId)
    const controller = new AbortController()
    this.#activeControllers.set(runId, controller)

    const startIdx = RELEASE_STAGES.indexOf(startStage)
    let current = this.#requireRun(runId)

    const nextStagesOnStart: Record<ReleaseStageId, StageResult> = {
      ...current.stages,
    }
    for (let i = startIdx; i < RELEASE_STAGES.length; i += 1) {
      const sId = RELEASE_STAGES[i]
      // If resuming only failed platforms on build_and_sign, keep build_and_sign metadata intact while marking running soon
      if (i === startIdx && retryPlatforms && sId === 'build_and_sign') {
        continue
      }
      if (nextStagesOnStart[sId].status !== 'succeeded' || i >= startIdx) {
        if (i === startIdx || nextStagesOnStart[sId].status !== 'succeeded') {
          nextStagesOnStart[sId] = {
            ...nextStagesOnStart[sId],
            status: 'pending',
            error: undefined,
          }
        }
      }
    }

    current = this.#store.saveRun({
      ...current,
      status: 'running',
      currentStage: startStage,
      finishedAt: undefined,
      updatedAt: new Date().toISOString(),
      stages: nextStagesOnStart,
    })

    try {
      for (let idx = startIdx; idx < RELEASE_STAGES.length; idx += 1) {
        if (controller.signal.aborted) {
          return this.#requireRun(runId)
        }

        const stageId = RELEASE_STAGES[idx]
        const latestBefore = this.#requireRun(runId)
        // Skip stages that already succeeded unless we explicitly started at them or retryPlatforms requires downstream refresh
        if (
          idx > startIdx
          && latestBefore.stages[stageId].status === 'succeeded'
          && !retryPlatforms
        ) {
          continue
        }

        const stageStartedAt = Date.now()
        const startedIso = new Date(stageStartedAt).toISOString()
        const prevStage = latestBefore.stages[stageId]

        current = this.#store.saveRun({
          ...latestBefore,
          status: 'running',
          currentStage: stageId,
          updatedAt: startedIso,
          stages: {
            ...latestBefore.stages,
            [stageId]: {
              ...prevStage,
              status: 'running',
              attempts: prevStage.attempts + 1,
              startedAt: startedIso,
              finishedAt: undefined,
              error: undefined,
            },
          },
        })

        const log: StageContext['log'] = (level, message, opts) => {
          this.#store.appendLog(runId, {
            level,
            stageId: opts?.stageId ?? stageId,
            platform: opts?.platform,
            source: opts?.source ?? 'adapter',
            message,
          })
        }

        const updatePlatform: StageContext['updatePlatform'] = (
          platform,
          patch,
        ) => {
          const latest = this.#requireRun(runId)
          const existingP = latest.platforms[platform]
          const nextP: PlatformRunState = {
            ...existingP,
            ...patch,
          }

          if (!latest.dryRun && patch.artifacts && patch.artifacts.length > 0) {
            for (const artifact of patch.artifacts) {
              this.#store.verifyAndRecordArtifact(
                latest.projectId,
                latest.tag,
                latest.buildNumber,
                artifact,
              )
            }
          }

          const updatedRun = this.#store.saveRun({
            ...latest,
            updatedAt: new Date().toISOString(),
            platforms: {
              ...latest.platforms,
              [platform]: nextP,
            },
          })
          current = updatedRun
          return updatedRun
        }

        const recordAcpDispatch: StageContext['recordAcpDispatch'] = (
          record,
        ) => {
          const latest = this.#requireRun(runId)
          const updatedRun = this.#store.saveRun({
            ...latest,
            updatedAt: new Date().toISOString(),
            acpDispatches: [...latest.acpDispatches, record],
          })
          current = updatedRun
          return updatedRun
        }

        try {
          const outcome = await this.#executor.executeStage(stageId, {
            run: this.#requireRun(runId),
            project,
            signal: controller.signal,
            ...(stageId === 'build_and_sign' && retryPlatforms
              ? { retryPlatforms }
              : {}),
            log,
            updatePlatform,
            recordAcpDispatch,
          })

          if (controller.signal.aborted) {
            return this.#requireRun(runId)
          }

          const finishedAt = Date.now()
          const latestAfter = this.#requireRun(runId)
          const stageStatus = outcome.status ?? 'succeeded'

          // Enforce immutable ledger for non-dryRun build/store outcomes
          if (!latestAfter.dryRun && stageId === 'build_and_sign') {
            this.#recordArtifactsInLedger(latestAfter)
          }
          if (!latestAfter.dryRun && stageId === 'store_upload') {
            this.#recordStoreSubmissionsInLedger(latestAfter)
          }

          current = this.#store.saveRun({
            ...latestAfter,
            updatedAt: new Date(finishedAt).toISOString(),
            ...(outcome.artifactsReportPath
              ? { artifactsReportPath: outcome.artifactsReportPath }
              : {}),
            ...(outcome.announcementDraft
              ? { announcementDraft: outcome.announcementDraft }
              : {}),
            stages: {
              ...latestAfter.stages,
              [stageId]: {
                ...latestAfter.stages[stageId],
                status: stageStatus,
                finishedAt: new Date(finishedAt).toISOString(),
                durationMs: finishedAt - stageStartedAt,
                ...(outcome.summary ? { summary: redactReleaseText(outcome.summary) } : {}),
                ...(outcome.metadata ? { metadata: outcome.metadata } : {}),
              },
            },
          })
        } catch (err: unknown) {
          if (controller.signal.aborted) {
            return this.#requireRun(runId)
          }
          const finishedAt = Date.now()
          const errMessage = redactReleaseText(
            err instanceof Error ? err.message : String(err),
          )
          const latestFailed = this.#requireRun(runId)
          current = this.#store.saveRun({
            ...latestFailed,
            status: 'paused_on_failure',
            currentStage: stageId,
            updatedAt: new Date(finishedAt).toISOString(),
            stages: {
              ...latestFailed.stages,
              [stageId]: {
                ...latestFailed.stages[stageId],
                status: 'failed',
                finishedAt: new Date(finishedAt).toISOString(),
                durationMs: finishedAt - stageStartedAt,
                error: errMessage,
              },
            },
          })

          this.#store.appendLog(runId, {
            level: 'error',
            stageId,
            source: 'orchestrator',
            message: `Stage "${stageId}" failed: ${errMessage}`,
          })

          if (project.acpPolicy.enabled && project.acpPolicy.autoDiagnoseOnFailure && this.#executor.runAcpAssist) {
            try {
              const failedPlatform = RELEASE_PLATFORMS.find(
                (p) => current.platforms[p].status === 'failed',
              )
              await this.dispatchAcpAssist(runId, {
                taskKind: 'failure_diagnosis',
                engine: project.acpPolicy.preferredEngine as AcpCodeAgentEngine,
                mode: 'readonly',
                stageId,
                ...(failedPlatform ? { platform: failedPlatform } : {}),
              })
            } catch (acpErr) {
              this.#store.appendLog(runId, {
                level: 'warn',
                stageId,
                source: 'acp',
                message: `Auto ACP failure diagnosis skipped: ${acpErr instanceof Error ? acpErr.message : String(acpErr)}`,
              })
            }
          }

          return this.#requireRun(runId)
        }
      }

      const doneAt = new Date().toISOString()
      const finalRun = this.#store.saveRun({
        ...this.#requireRun(runId),
        status: 'succeeded',
        finishedAt: doneAt,
        updatedAt: doneAt,
      })

      this.#store.appendLog(runId, {
        level: 'info',
        source: 'orchestrator',
        message: `Release run ${runId} completed all 7 stages successfully.`,
      })
      return finalRun
    } finally {
      this.#activeControllers.delete(runId)
    }
  }

  #recordArtifactsInLedger(run: ReleaseRun): void {
    for (const platform of RELEASE_PLATFORMS) {
      const pState = run.platforms[platform]
      if (!pState.enabled) continue
      for (const artifact of pState.artifacts) {
        this.#store.verifyAndRecordArtifact(
          run.projectId,
          run.tag,
          run.buildNumber,
          artifact,
        )
      }
    }
  }

  #recordStoreSubmissionsInLedger(run: ReleaseRun): void {
    for (const platform of RELEASE_PLATFORMS) {
      const pState = run.platforms[platform]
      if (!pState.enabled || !pState.storeUpload) continue
      const upload: StoreUploadOutcome = pState.storeUpload
      if (upload.status === 'succeeded' && upload.target !== 'none') {
        this.#store.recordStoreSubmission(
          run.projectId,
          run.tag,
          run.buildNumber,
          platform,
          upload.target,
          upload.track,
          upload.externalBuildId,
        )
      }
    }
  }

  #requireProject(projectId: string): ReleaseProjectConfig {
    const project = this.#store.getProject(projectId)
    if (!project) {
      throw new Error(`Unknown release project "${projectId}"`)
    }
    return project
  }

  #requireRun(runId: string): ReleaseRun {
    const run = this.#store.getRun(runId)
    if (!run) {
      throw new Error(`Unknown release run "${runId}"`)
    }
    return run
  }
}

export type { ReleaseArtifact }
