import { useCallback, useEffect, useState, type ReactElement } from 'react'
import {
  RELEASE_PLATFORMS,
  type AcpCodeAgentEngine,
  type AcpCodeAgentMode,
  type AcpStatusResponse,
  type AcpTaskKind,
  type CredentialsReadiness,
  type PreflightReport,
  type ReleaseLogEntry,
  type ReleasePlatform,
  type ReleaseProjectConfig,
  type ReleaseRun,
  type ReleaseRunSummary,
  type ReleaseStageId,
} from '../../types.js'
import { createHttpReleaseTransport, type ReleaseOrchestratorTransport } from '../transport.js'
import { AcpAgentBar } from './AcpAgentBar.js'
import { LogStreamViewer } from './LogStreamViewer.js'
import { PlatformMatrixGrid } from './PlatformMatrixGrid.js'
import { StageTimeline } from './StageTimeline.js'

export interface ReleaseConsoleViewProps {
  readonly transport?: ReleaseOrchestratorTransport
}

export function ReleaseConsoleView(props: ReleaseConsoleViewProps): ReactElement {
  const [transport] = useState<ReleaseOrchestratorTransport>(
    () => props.transport ?? createHttpReleaseTransport(),
  )
  const [projects, setProjects] = useState<ReleaseProjectConfig[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState<string>('xconnect')
  const [credentialsReady, setCredentialsReady] = useState<CredentialsReadiness | null>(null)
  const [acpStatus, setAcpStatus] = useState<AcpStatusResponse | null>(null)
  const [runs, setRuns] = useState<ReleaseRunSummary[]>([])
  const [activeRun, setActiveRun] = useState<ReleaseRun | null>(null)
  const [logs, setLogs] = useState<ReleaseLogEntry[]>([])
  const [preflight, setPreflight] = useState<PreflightReport | null>(null)

  const [version, setVersion] = useState('1.1.5')
  const [buildNumber, setBuildNumber] = useState('24')
  const [tag, setTag] = useState('v1.1.5')
  const [dryRun, setDryRun] = useState(true)
  const [selectedPlatforms, setSelectedPlatforms] = useState<Record<ReleasePlatform, boolean>>({
    macos: true,
    ios: true,
    android: true,
    windows: true,
    linux: true,
  })

  const [acpEngine, setAcpEngine] = useState<AcpCodeAgentEngine>('auto')
  const [acpMode, setAcpMode] = useState<AcpCodeAgentMode>('readonly')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const refreshAll = useCallback(async () => {
    const [projRes, acpRes, runsList] = await Promise.all([
      transport.listProjects(),
      transport.getAcpStatus(selectedProjectId),
      transport.listRuns(selectedProjectId),
    ])
    setProjects(projRes.projects)
    setCredentialsReady(projRes.credentialsReady)
    setAcpStatus(acpRes)
    setRuns(runsList)
    if (!activeRun && runsList.length > 0) {
      const detail = await transport.getRun(runsList[0].runId, 0)
      setActiveRun(detail.run)
      setLogs(detail.logs)
    }
  }, [activeRun, selectedProjectId, transport])

  useEffect(() => {
    void refreshAll().catch((err) => {
      setError(err instanceof Error ? err.message : String(err))
    })
  }, [refreshAll])

  const loadRunDetail = async (runId: string) => {
    const detail = await transport.getRun(runId, 0)
    setActiveRun(detail.run)
    setLogs(detail.logs)
  }

  const enabledPlatformList = RELEASE_PLATFORMS.filter((p) => selectedPlatforms[p])

  const handlePreflight = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const report = await transport.runPreflight({
        projectId: selectedProjectId,
        version: version.trim(),
        buildNumber: Number(buildNumber) || 1,
        tag: tag.trim(),
        platforms: enabledPlatformList,
      })
      setPreflight(report)
      setCredentialsReady(report.credentialsReady)
      setNotice(
        report.passed
          ? `预检通过（Warnings: ${report.warningsCount}）`
          : `预检发现 ${report.blockersCount} 个阻塞项`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleStartRelease = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const run = await transport.createRun({
        projectId: selectedProjectId,
        version: version.trim(),
        buildNumber: Number(buildNumber) || 1,
        tag: tag.trim(),
        platforms: enabledPlatformList,
        dryRun,
        acpEngine,
      })
      await loadRunDetail(run.runId)
      const runsList = await transport.listRuns(selectedProjectId)
      setRuns(runsList)
      setNotice(`发版任务 ${run.runId} 当前状态：${run.status}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleResumeStage = async (stageId: ReleaseStageId) => {
    if (!activeRun) return
    setBusy(true)
    setError(null)
    try {
      const updated = await transport.resumeRun(activeRun.runId, { fromStage: stageId })
      await loadRunDetail(updated.runId)
      setNotice(`已从阶段 ${stageId} 断点续跑`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRetryPlatform = async (platform: ReleasePlatform) => {
    if (!activeRun) return
    setBusy(true)
    setError(null)
    try {
      const updated = await transport.resumeRun(activeRun.runId, {
        retryPlatforms: [platform],
      })
      await loadRunDetail(updated.runId)
      setNotice(`已重试平台 ${platform}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCancel = async () => {
    if (!activeRun) return
    setBusy(true)
    try {
      const updated = await transport.cancelRun(activeRun.runId)
      await loadRunDetail(updated.runId)
      setNotice(`已安全中止 ${updated.runId}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDispatchAcp = async (taskKind: AcpTaskKind) => {
    if (!activeRun) return
    setBusy(true)
    setError(null)
    try {
      const res = await transport.dispatchAcpAssist(activeRun.runId, {
        taskKind,
        engine: acpEngine,
        mode: acpMode,
        stageId: activeRun.currentStage,
      })
      await loadRunDetail(res.run.runId)
      setNotice(`ACP [${res.dispatch.engineResolved}] (${res.dispatch.mode}) 执行状态: ${res.dispatch.status}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const currentProject = projects.find((p) => p.id === selectedProjectId)

  return (
    <section className="dsh-ro-shell" data-testid="release-orchestrator-console">
      <div className="dsh-ro-card">
        <div className="dsh-ro-header">
          <div>
            <h2 className="dsh-ro-title">多端发版控制台 · Release Orchestrator</h2>
            <p className="dsh-ro-subtitle">
              7 阶段确定性状态机 · 覆盖 macOS / iOS / Android / Windows / Linux（排除 HarmonyOS）· TestFlight / R2 &amp; OSS / GitOps 闭环
            </p>
          </div>
          <div className="dsh-ro-row">
            {credentialsReady ? (
              <>
                <span className={`dsh-ro-pill ${credentialsReady.appleCert ? 'is-ok' : 'is-warn'}`}>
                  Apple Cert: {credentialsReady.appleCert ? '就绪' : '缺失'}
                </span>
                <span className={`dsh-ro-pill ${credentialsReady.ascApiKey ? 'is-ok' : 'is-warn'}`}>
                  ASC Key: {credentialsReady.ascApiKey ? '就绪' : '缺失'}
                </span>
                <span className={`dsh-ro-pill ${credentialsReady.vault ? 'is-ok' : 'is-warn'}`}>
                  Vault: {credentialsReady.vault ? '就绪' : '缺失'}
                </span>
                <span className={`dsh-ro-pill ${credentialsReady.github ? 'is-ok' : 'is-warn'}`}>
                  GitHub: {credentialsReady.github ? '就绪' : '缺失'}
                </span>
              </>
            ) : null}
          </div>
        </div>

        <div className="dsh-ro-row" style={{ marginTop: 12 }}>
          <label style={{ fontSize: 12 }}>
            项目:{' '}
            <select
              className="dsh-ro-select"
              value={selectedProjectId}
              onChange={(e) => setSelectedProjectId(e.target.value)}
              disabled={busy}
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName} ({p.repoSlug})
                </option>
              ))}
            </select>
          </label>
          <input
            className="dsh-ro-input"
            value={version}
            onChange={(e) => setVersion(e.target.value)}
            placeholder="Version (e.g. 1.1.5)"
            disabled={busy}
            style={{ width: 110 }}
          />
          <input
            className="dsh-ro-input"
            value={buildNumber}
            onChange={(e) => setBuildNumber(e.target.value)}
            placeholder="Build"
            disabled={busy}
            style={{ width: 70 }}
          />
          <input
            className="dsh-ro-input"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            placeholder="Tag (v1.1.5)"
            disabled={busy}
            style={{ width: 130 }}
          />
          <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
            <input
              type="checkbox"
              checked={dryRun}
              onChange={(e) => setDryRun(e.target.checked)}
              disabled={busy}
            />
            Dry-Run 演练
          </label>
          <button type="button" className="dsh-ro-btn" onClick={handlePreflight} disabled={busy}>
            运行预检
          </button>
          <button
            type="button"
            className="dsh-ro-btn is-primary"
            onClick={handleStartRelease}
            disabled={busy}
          >
            {dryRun ? '启动 Dry-Run 发版' : '启动五端发版'}
          </button>
          {activeRun && activeRun.status === 'running' ? (
            <button type="button" className="dsh-ro-btn" onClick={handleCancel}>
              安全中止
            </button>
          ) : null}
        </div>

        <div className="dsh-ro-row" style={{ marginTop: 8 }}>
          {RELEASE_PLATFORMS.map((platform) => (
            <label key={platform} style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={selectedPlatforms[platform]}
                onChange={(e) =>
                  setSelectedPlatforms((prev) => ({ ...prev, [platform]: e.target.checked }))
                }
                disabled={busy}
              />
              {platform}
            </label>
          ))}
        </div>
      </div>

      {error ? (
        <div className="dsh-ro-card" role="alert" style={{ borderColor: '#dc2626', color: '#dc2626' }}>
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="dsh-ro-card" role="status" style={{ borderColor: '#16a34a', color: '#15803d' }}>
          {notice}
        </div>
      ) : null}

      <AcpAgentBar
        status={acpStatus}
        selectedEngine={acpEngine}
        selectedMode={acpMode}
        onSelectEngine={setAcpEngine}
        onSelectMode={setAcpMode}
        onRefresh={() => void refreshAll()}
        onDispatch={(kind) => void handleDispatchAcp(kind)}
        canDispatch={Boolean(activeRun)}
        busy={busy}
      />

      {preflight ? (
        <div className="dsh-ro-card" data-testid="preflight-report">
          <div className="dsh-ro-header" style={{ marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>
              预检清单 ({preflight.tag} · Build {preflight.buildNumber})
            </strong>
            <span className={`dsh-ro-pill ${preflight.passed ? 'is-ok' : 'is-err'}`}>
              {preflight.passed ? '通过' : `阻塞 (${preflight.blockersCount})`}
            </span>
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
            {preflight.items.map((item) => (
              <li key={item.id}>
                <strong>[{item.severity.toUpperCase()}]</strong> {item.title}: {item.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {activeRun ? (
        <>
          <StageTimeline
            run={activeRun}
            busy={busy}
            onResumeStage={(stageId) => void handleResumeStage(stageId)}
          />
          <PlatformMatrixGrid
            run={activeRun}
            busy={busy}
            onRetryPlatform={(p) => void handleRetryPlatform(p)}
          />
          <LogStreamViewer run={activeRun} logs={logs} />
        </>
      ) : null}

      {currentProject ? (
        <div className="dsh-ro-card">
          <strong style={{ fontSize: 13 }}>商店链接与渠道状态 ({currentProject.id})</strong>
          <div style={{ fontSize: 12, opacity: 0.78, marginTop: 4 }}>
            GitOps ConfigMap: <code>{currentProject.gitops.downloadChannelsPath}</code> · Distribution Workflow: <code>{currentProject.distribution.refreshWorkflow}</code>
          </div>
        </div>
      ) : null}

      {runs.length > 0 ? (
        <div className="dsh-ro-card">
          <strong style={{ fontSize: 13 }}>最近发版任务</strong>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
            {runs.slice(0, 6).map((item) => (
              <button
                key={item.runId}
                type="button"
                className="dsh-ro-btn"
                style={{ textAlign: 'left', display: 'flex', justifyContent: 'space-between' }}
                onClick={() => void loadRunDetail(item.runId)}
              >
                <span>
                  <code>{item.runId}</code> ({item.tag} · b{item.buildNumber}{item.dryRun ? ' · dry-run' : ''})
                </span>
                <span>{item.status}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  )
}
