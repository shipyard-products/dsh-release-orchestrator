import type { ReactElement } from 'react'
import type {
  AcpCodeAgentEngine,
  AcpCodeAgentMode,
  AcpStatusResponse,
  AcpTaskKind,
} from '../../types.js'

export function AcpAgentBar({
  status,
  selectedEngine,
  selectedMode,
  onSelectEngine,
  onSelectMode,
  onRefresh,
  onDispatch,
  canDispatch,
  busy,
}: {
  readonly status: AcpStatusResponse | null
  readonly selectedEngine: AcpCodeAgentEngine
  readonly selectedMode: AcpCodeAgentMode
  readonly onSelectEngine: (engine: AcpCodeAgentEngine) => void
  readonly onSelectMode: (mode: AcpCodeAgentMode) => void
  readonly onRefresh: () => void
  readonly onDispatch?: (taskKind: AcpTaskKind) => void
  readonly canDispatch: boolean
  readonly busy: boolean
}): ReactElement {
  return (
    <div className="dsh-ro-card" data-testid="acp-agent-bar">
      <div className="dsh-ro-header">
        <div>
          <strong style={{ fontSize: 13 }}>ACP / Headless Code Agent 协同调度</strong>
          <div className="dsh-ro-subtitle">
            通道: <code>{status?.source ?? 'detecting'}</code> · 测试/构建模型 Map:
            {' '}
            <code>GPT 6.1 terra (light)</code> · <code>Grok 4.7</code> · <code>Gemini 4 Hydrogen (low)</code>
          </div>
        </div>
        <div className="dsh-ro-row">
          <select
            className="dsh-ro-select"
            value={selectedEngine}
            onChange={(e) => onSelectEngine(e.target.value as AcpCodeAgentEngine)}
            disabled={busy}
            aria-label="ACP Engine"
          >
            <option value="auto">auto (推荐)</option>
            <option value="codex-acp">codex-acp · GPT 6.1 terra (light)</option>
            <option value="grok-build-acp">grok-build-acp · Grok 4.7</option>
            <option value="antigravity-acp">antigravity-acp · Gemini 4 Hydrogen (low)</option>
            <option value="gemini-acp">gemini-acp</option>
          </select>
          <button
            type="button"
            className={`dsh-ro-btn ${selectedMode === 'readonly' ? 'is-primary' : ''}`}
            onClick={() => onSelectMode('readonly')}
            disabled={busy}
          >
            readonly
          </button>
          <button
            type="button"
            className={`dsh-ro-btn ${selectedMode === 'worktree_repair' ? 'is-primary' : ''}`}
            onClick={() => onSelectMode('worktree_repair')}
            disabled={busy}
          >
            worktree_repair
          </button>
          <button type="button" className="dsh-ro-btn" onClick={onRefresh} disabled={busy}>
            刷新
          </button>
        </div>
      </div>

      {status ? (
        <div className="dsh-ro-grid" style={{ marginTop: 10 }}>
          {status.clis.map((cli) => (
            <div
              key={cli.engine}
              data-testid={`acp-cli-${cli.engine}`}
              style={{
                padding: '8px 10px',
                borderRadius: 8,
                border: '1px solid rgba(128,128,128,0.22)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600 }}>{cli.engine}</div>
                <div className="dsh-ro-mono" style={{ fontSize: 11, opacity: 0.72, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {cli.version ?? cli.command} · {cli.transport}
                </div>
                {cli.configuredModel ? (
                  <div style={{ fontSize: 11, opacity: 0.85 }}>
                    模型: {cli.configuredModel.displayName}
                  </div>
                ) : null}
              </div>
              <span className={`dsh-ro-pill ${cli.available ? 'is-ok' : ''}`}>
                {cli.available ? '可用' : '未检测到'}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {onDispatch ? (
        <div className="dsh-ro-row" style={{ marginTop: 10 }}>
          <button
            type="button"
            className="dsh-ro-btn"
            disabled={busy || !canDispatch}
            onClick={() => onDispatch('failure_diagnosis')}
          >
            ACP 只读故障诊断 (readonly)
          </button>
          <button
            type="button"
            className="dsh-ro-btn"
            disabled={busy || !canDispatch}
            onClick={() => onDispatch('worktree_fix')}
          >
            ACP 隔离 Worktree 修复 (worktree_repair)
          </button>
          <button
            type="button"
            className="dsh-ro-btn"
            disabled={busy || !canDispatch}
            onClick={() => onDispatch('release_notes_draft')}
          >
            ACP 润色双语发布公告
          </button>
        </div>
      ) : null}
    </div>
  )
}
