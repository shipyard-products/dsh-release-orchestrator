import { useEffect, useState, type ReactElement } from 'react'
import {
  RELEASE_PLATFORMS,
  type AcpCodeAgentEngine,
  type CredentialsReadiness,
  type ExecutionBackend,
  type ReleaseProjectConfig,
} from '../../types.js'
import { createHttpReleaseTransport, type ReleaseOrchestratorTransport } from '../transport.js'

export interface ReleaseSettingsPageProps {
  readonly transport?: ReleaseOrchestratorTransport
}

export function ReleaseSettingsPage(props: ReleaseSettingsPageProps): ReactElement {
  const [transport] = useState<ReleaseOrchestratorTransport>(
    () => props.transport ?? createHttpReleaseTransport(),
  )
  const [projects, setProjects] = useState<ReleaseProjectConfig[]>([])
  const [selectedId, setSelectedId] = useState('xconnect')
  const [credentialsReady, setCredentialsReady] = useState<CredentialsReadiness | null>(null)
  const [draft, setDraft] = useState<ReleaseProjectConfig | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void transport
      .listProjects()
      .then((res) => {
        setProjects(res.projects)
        setCredentialsReady(res.credentialsReady)
        const active = res.projects.find((p) => p.id === selectedId) ?? res.projects[0] ?? null
        setDraft(active)
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err))
      })
  }, [selectedId, transport])

  const handleSave = async () => {
    if (!draft) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await transport.saveProject(draft)
      setDraft(saved)
      setProjects((prev) => prev.map((p) => (p.id === saved.id ? saved : p)))
      setNotice(`已保存项目 ${saved.id} 的发版配置（零明文凭据）`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!draft) {
    return (
      <div className="dsh-ro-shell" data-testid="release-settings-page">
        <div className="dsh-ro-card">正在加载多端发版配置...</div>
      </div>
    )
  }

  return (
    <section className="dsh-ro-shell" data-testid="release-settings-page">
      <div className="dsh-ro-card">
        <div className="dsh-ro-header">
          <div>
            <h2 className="dsh-ro-title">多端发版编排设置 · Release Orchestrator</h2>
            <p className="dsh-ro-subtitle">
              仅保存仓库、构建节点、商店链接与 ACP 模型映射（严禁在设置表单保存任何明文 Token/证书密码）
            </p>
          </div>
          <select
            className="dsh-ro-select"
            value={draft.id}
            onChange={(e) => {
              const id = e.target.value
              setSelectedId(id)
              const found = projects.find((p) => p.id === id) ?? null
              setDraft(found)
            }}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.displayName}</option>
            ))}
          </select>
        </div>

        {error ? <div style={{ color: '#dc2626', fontSize: 12, marginTop: 8 }}>{error}</div> : null}
        {notice ? <div style={{ color: '#15803d', fontSize: 12, marginTop: 8 }}>{notice}</div> : null}

        <div className="dsh-ro-grid" style={{ marginTop: 12 }}>
          <label style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            目标 GitHub 仓库
            <input
              className="dsh-ro-input"
              value={draft.repoSlug}
              onChange={(e) => setDraft({ ...draft, repoSlug: e.target.value })}
            />
          </label>
          <label style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            本地工作区路径
            <input
              className="dsh-ro-input"
              value={draft.localRepoPath}
              onChange={(e) => setDraft({ ...draft, localRepoPath: e.target.value })}
            />
          </label>
          <label style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            执行后端模式
            <select
              className="dsh-ro-select"
              value={draft.executionBackend}
              onChange={(e) =>
                setDraft({ ...draft, executionBackend: e.target.value as ExecutionBackend })
              }
            >
              <option value="hybrid_self_hosted">混合自托管 (本地Mac + 远程节点)</option>
              <option value="github_actions">GitHub Actions</option>
              <option value="mixed">按平台混合</option>
            </select>
          </label>
          <label style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            默认 ACP Code Agent 引擎
            <select
              className="dsh-ro-select"
              value={draft.acpPolicy.preferredEngine}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  acpPolicy: {
                    ...draft.acpPolicy,
                    preferredEngine: e.target.value as AcpCodeAgentEngine,
                  },
                })
              }
            >
              <option value="auto">auto</option>
              <option value="codex-acp">codex-acp (GPT 6.1 terra light)</option>
              <option value="grok-build-acp">grok-build-acp (Grok 4.7)</option>
              <option value="antigravity-acp">antigravity-acp (Gemini 4 Hydrogen low)</option>
              <option value="gemini-acp">gemini-acp</option>
            </select>
          </label>
        </div>

        <div className="dsh-ro-grid" style={{ marginTop: 12 }}>
          <label style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            Distribution 仓库与工作流
            <input
              className="dsh-ro-input"
              value={`${draft.distribution.repoSlug} :: ${draft.distribution.refreshWorkflow}`}
              readOnly
            />
          </label>
          <label style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            GitOps ConfigMap 路径
            <input
              className="dsh-ro-input"
              value={draft.gitops.downloadChannelsPath}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  gitops: { ...draft.gitops, downloadChannelsPath: e.target.value },
                })
              }
            />
          </label>
        </div>

        <div style={{ marginTop: 12 }}>
          <strong style={{ fontSize: 12 }}>五端开关（明确排除 HarmonyOS）</strong>
          <div className="dsh-ro-row" style={{ marginTop: 6 }}>
            {RELEASE_PLATFORMS.map((platform) => (
              <label key={platform} style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
                <input
                  type="checkbox"
                  checked={draft.platforms[platform].enabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      platforms: {
                        ...draft.platforms,
                        [platform]: {
                          ...draft.platforms[platform],
                          enabled: e.target.checked,
                        },
                      },
                    })
                  }
                />
                {platform} ({draft.platforms[platform].backend})
              </label>
            ))}
          </div>
        </div>

        {credentialsReady ? (
          <div style={{ marginTop: 12 }}>
            <strong style={{ fontSize: 12 }}>Host 凭据就绪灯板（只读脱敏）</strong>
            <div className="dsh-ro-row" style={{ marginTop: 6 }}>
              {Object.entries(credentialsReady.details).map(([key, detail]) => (
                <span key={key} className={`dsh-ro-pill ${detail.ready ? 'is-ok' : 'is-warn'}`}>
                  {key}: {detail.ready ? `ready (${detail.source})` : 'missing'}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        <div style={{ marginTop: 14 }}>
          <button
            type="button"
            className="dsh-ro-btn is-primary"
            onClick={() => void handleSave()}
            disabled={busy}
          >
            保存项目配置
          </button>
        </div>
      </div>
    </section>
  )
}
